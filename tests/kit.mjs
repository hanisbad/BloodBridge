// Compare the shipped Windows SDK modes within each temporary browser profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkArchive, extractArchive } from './archives.mjs'
import { assertNoTestKeys } from './live.mjs'
import { binary } from './background.mjs'
import { titleFor } from './benchmark-tools.mjs'

const root = path.resolve(import.meta.dirname, '..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const version = json(path.join(root, 'package.json')).version
const sdk = path.join(root, 'dist', 'BloodBridge-SDK-' + version + '-win-x64.zip')
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')

const run = (cmd, args, cwd) => execFileSync(cmd, args,
  { cwd, windowsHide:true, timeout:120000, encoding:'utf8', stdio:['ignore','pipe','pipe'] })

function install(dir, version, archive, prepare, config, folder = version) {
  const cwd = path.join(dir, folder)
  mkdirSync(cwd)
  writeFileSync(path.join(cwd,'package.json'), '{"name":"test-consumer","private":true}')
  const project = path.join(cwd, 'sample')
  const host = 'org.example.test_' + randomUUID().replaceAll('-', '')
  const entry = path.join(cwd,'node_modules/@bloodbridge/cli/cli.mjs')
  const cli = (...args) => run(process.execPath, [entry,...args], project)
  const ids = config ? ['--chromium-id', config.chromiumId, '--firefox-id', config.firefoxId] : []
  extractArchive(archive,cwd)
  run(process.execPath, [npm,'install','--offline','--no-audit','--no-fund','--ignore-scripts',
    './bloodbridge-cli-' + version + '.tgz'], cwd)
  run(process.execPath, [entry,'init','sample','--host',host,...ids], cwd)
  prepare?.(project, version)
  cli('build')
  const built = json(path.join(project,'bloodbridge.json'))
  assert.equal(built.host, host)
  if (config) {
    assert.equal(built.chromiumId, config.chromiumId)
    assert.equal(built.firefoxId, config.firefoxId)
  }
  return { project, host, config:built, cli, binarySHA256:sha(path.join(project,'dist/host.exe')) }
}

export function checkFiles(data, host, files, legacy, caller) {
  const app = path.join(data, 'app_' + createHash('sha256').update(host).digest('hex').slice(0,20))
  const receiptDir = path.join(app, 'receipts')
  const outputs = path.join(app, 'files')
  const keys = files.map(f => 'k-' + f.key).sort()
  assert.deepEqual(readdirSync(receiptDir).sort(), keys)
  if (!legacy) assert.deepEqual(readdirSync(outputs).sort(), keys)
  for (const f of files) {
    const dir = path.join(receiptDir,'k-' + f.key)
    const output = legacy ? dir : path.join(outputs,'k-' + f.key)
    assert.equal(f.path, path.join(output,'clip.txt'))
    assert.deepEqual(readdirSync(dir).sort(), legacy ? ['clip.txt','receipt.json'] : ['receipt.json'])
    if (!legacy) assert.deepEqual(readdirSync(output), ['clip.txt'])
    const receipt = json(path.join(dir, 'receipt.json'))
    if (caller) {
      assert.equal(receipt.key, f.key)
      assert.equal(receipt.caller, caller)
      assert.equal(receipt.operation, 'clip.save')
    }
    const saved = receipt.result
    assert.ok(saved.ok && !saved.replayed && saved.data.path === f.path)
    const expected = Buffer.from(titleFor(f.index, f.size))
    assert.equal(expected.length, f.size)
    assert.deepEqual(readFileSync(f.path), expected)
  }
}

async function registered(hosts, args, test) {
  if (!hosts.length) return test()
  const [{ host, cli }, ...next] = hosts
  assertNoTestKeys(host)
  try {
    cli('register', ...args)
    cli('verify', ...args)
    await registered(next, args, test)
  } finally {
    cli('unregister', ...args)
    assertNoTestKeys(host)
    console.log('PASS temporary registration removed')
  }
}

// The SDKs use the same extension ID, separate temporary native names and
// separate output roots. A failing assertion still cleans up registrations.
export async function runBenchmark(settings, { prior, reference, prepare, preparePrior = prepare }, profileRun) {
  const {names, rounds} = settings
  const binaries = Object.fromEntries(names.map(name => [name, binary(name)]))
  const info = {
    version, sdkSHA256:sha(sdk), started:new Date().toISOString(),
    hostOS:os.type() + ' ' + os.release() + ' ' + os.arch(),
    cpu:os.cpus()[0].model, memoryGiB:Math.round(os.totalmem()/2**30*10)/10,
    node:process.version, blood:run('blood',['--version'],root).trim(),
    playwright:json(path.join(root, 'node_modules/playwright/package.json')).version,
    ...settings, runs:[]
  }
  const temp = realpathSync(os.tmpdir())
  const dir = mkdtempSync(path.join(temp, 'BloodBridge-bench-'))
  try {
    const current = install(dir,version,sdk,prepare)
    info.binarySHA256 = current.binarySHA256
    function archive(version, key, setup) {
      if (!version) return
      const file = path.join(root, 'dist', 'BloodBridge-SDK-'+version+'-win-x64.zip')
      const sdkSHA256 = checkArchive(file,version)
      const project = install(dir,version,file,setup,current.config,key)
      info[key] = { version, sdkSHA256, binarySHA256:project.binarySHA256 }
      return project
    }
    const old = archive(prior,'previous',preparePrior)
    const middle = archive(reference,'reference',prepare)
    const args = ['--browser', names.join(',')]
    await registered([current,old,middle].filter(Boolean), args, async () => {
      for (let round = 0; round < rounds; round++) {
        for (let j = 0; j < names.length; j++) {
          const name = names[(round+j) % names.length]
          console.log('Running',name,binaries[name].product,'round',round+1,'of',rounds)
          info.runs.push(await profileRun({dir,name,round,current,old,middle,binary:binaries[name],info,checkFiles}))
        }
      }
    })
  } finally {
    assert.equal(realpathSync(dir), dir)
    assert.equal(path.dirname(dir), temp)
    assert.ok(path.basename(dir).startsWith('BloodBridge-bench-'))
    rmSync(dir, { recursive:true, force:true, maxRetries:5 })
  }
  info.finished = new Date().toISOString()
  return info
}

export function saveReport(tag, info, report) {
  const out = path.join(root, 'dist', tag+'-'+info.version+'-'+info.started.replaceAll(/[:.]/g,'-')+'.json')
  const markdown = out.slice(0,-5)+'.md'
  const rendered = report(info, path.basename(out))
  writeFileSync(out, JSON.stringify(info, null, 2)+'\n', { flag:'wx' })
  writeFileSync(markdown, rendered, {flag:'wx'})
  console.log('PASS profiles removed. Saved',out,'and',markdown)
  return out
}
