// Supply --from 0.6.0 to check the last session-capable release.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { checkArchive, extractArchive } from './archives.mjs'
import { encodeFrame, decodeFrame, createClient } from '../packages/client/index.js'

const {values:{from}} = parseArgs({options:{from:{type:'string',default:'0.3.0'}}})
assert.ok(['0.3.0','0.5.0','0.6.0'].includes(from), 'Use --from 0.3.0, 0.5.0 or 0.6.0')
const oneShot = from === '0.3.0'
const root = path.resolve(import.meta.dirname, '..')
const version = JSON.parse(readFileSync(path.join(root,'package.json'))).version
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')
const temp = realpathSync(tmpdir())
const dir = mkdtempSync(path.join(temp,'Bridge upgrade-'))
const project = path.join(dir,'old project')
const example = path.join(dir,'example')
const env = { ...process.env, BLOODBRIDGE_DATA_DIR:path.join(dir,'test data') }
const host = 'org.example.test_' + randomUUID().replaceAll('-','')
const run = (cmd, args, cwd) => execFileSync(cmd, args,
  { env, cwd, windowsHide:true, timeout:120000, encoding:'utf8', stdio:['ignore','pipe','pipe'] })
function install(v) {
  const cwd = path.join(dir,v)
  const sdk = path.join(root,'dist','BloodBridge-SDK-'+v+'-win-x64.zip')
  if (v === from) checkArchive(sdk, v)
  mkdirSync(cwd)
  writeFileSync(path.join(cwd,'package.json'),'{"name":"upgrade","private":true}')
  extractArchive(sdk,cwd)
  run(process.execPath,[npm,'install','--offline','--ignore-scripts','--no-audit','--no-fund',
    './bloodbridge-cli-'+v+'.tgz'],cwd)
  return (...args) => run(process.execPath,[path.join(cwd,'node_modules/@bloodbridge/cli/cli.mjs'), ...args],
    args[0] === 'init' ? dir : project)
}

try {
  const legacy = install(from)
  const cli = install(version)
  legacy('init',project,'--host',host)
  cli('init',example,'--host',host+'.new')
  const main = path.join(project,'host/main.blood')
  const custom = text => text.replaceAll('clip.save','book.save')
  const source = custom(readFileSync(main,'utf8'))
  const template = custom(readFileSync(path.join(example,'host/main.blood'),'utf8'))
  writeFileSync(main,source)
  const configFile = path.join(project,'bloodbridge.json')
  const originalIDs = readFileSync(configFile,'utf8')
  const caller = ['chrome-extension://'+JSON.parse(originalIDs).chromiumId+'/']
  const exe = path.join(project,'dist/host.exe')
  const payload = {title:'Preserve me Ω'}
  legacy('build')
  const before = decodeFrame(execFileSync(exe,caller,{env,windowsHide:true,timeout:15000,
    input:encodeFrame({v:1,id:'a',op:'book.save',idempotency_key:'prior',payload})}))
  assert.ok(before.ok && !before.replayed)
  assert.equal(readFileSync(before.data.path,'utf8'),payload.title)

  // Installing a new CLI does not overwrite copied source or enable sessions.
  const call = key => JSON.parse(cli('call','book.save',JSON.stringify(payload),'--key',key))
  assert.equal(call('prior').replayed,true)
  // 0.6 already recorded hashes of the project inputs and outputs.
  if (from === '0.6.0') assert.match(cli('doctor'), /PASS Firefox native ping/)
  else assert.throws(()=>cli('doctor'),/build first/)
  if (oneShot) assert.throws(()=>cli('test','--session'), e => e.status === 1 && /session|bridge\.serve/i.test(e.stderr))
  else assert.match(cli('test','--session'), /grouped calls/)
  assert.equal(readFileSync(main,'utf8'),source)
  console.log('PASS',from,'old project replay and',oneShot?'session rejection':'grouped calls')

  cpSync(path.join(example,'bridge'),path.join(project,'bridge'),{recursive:true})
  copyFileSync(path.join(example,'client.d.ts'),path.join(project,'client.d.ts'))
  writeFileSync(main,source.slice(0,source.indexOf('pub fn main()'))+template.slice(template.indexOf('pub fn main()')))
  assert.equal(cli('test','--session').match(/two pings answered/g).length,2)
  assert.equal(call('prior').data.path,before.data.path)
  assert.equal(call('prior').replayed,true)
  const native = createClient(host,{send:(_,q) => decodeFrame(execFileSync(exe,caller,
    {env,windowsHide:true,timeout:15000,input:encodeFrame(q)}))})
  const status = key => native.status('book.save',key)
  assert.equal(await status('prior'),from === '0.6.0' ? 'recorded_success' : 'unconfirmed')
  console.log('PASS migrated entry point preserves customized operations and',from,'receipts')

  const child = spawn(exe, caller, {env,windowsHide:true,timeout:60000})
  const closed = once(child,'close')
  try {
    child.stdin.write(encodeFrame({v:1,id:'hello',op:'bridge.session',idempotency_key:'hello',payload:{}}))
    let packet = Buffer.alloc(0)
    while (packet.length < 4 || packet.length < 4 + packet.readUInt32LE(0)) {
      const [chunk] = await once(child.stdout,'data',{signal:AbortSignal.timeout(5000)})
      packet = Buffer.concat([packet,chunk])
    }
    const hello = decodeFrame(packet)
    assert.equal(hello.data.session,1)
    assert.equal(hello.data.compact,1)
    writeFileSync(main,template)
    try {
      cli('build')
      console.log('PASS compiler allowed replacement while previous session was open')
    } catch (error) {
      assert.match(error.stderr,/host\.exe is in use.*session\.close/)
      assert.throws(()=>cli('doctor'),/build first/)
      console.log('PASS locked executable diagnostic and invalid build guard')
    }
  } finally {
    child.stdin.end()
    assert.deepEqual(await closed,[0,null])
  }
  cli('build')
  const newer = call('next')
  assert.ok(!newer.replayed && newer.data.path.includes(path.join('files','k-next')))
  assert.equal(readFileSync(newer.data.path,'utf8'),payload.title)
  assert.equal(await status('next'),'recorded_success')
  assert.equal(call('prior').replayed,true)
  const pruned = JSON.parse(cli('prune','--keep','0','--apply')).keys
  assert.deepEqual(pruned.sort(),oneShot ? ['next'] : ['next','prior'])
  assert.equal(await status('next'),'unconfirmed')
  if (oneShot) assert.equal(call('prior').replayed,true)
  else assert.throws(()=>call('prior'), /output_unavailable/)
  assert.equal(readFileSync(before.data.path,'utf8'),payload.title)
  assert.equal(readFileSync(newer.data.path,'utf8'),payload.title)
  assert.equal(readFileSync(configFile,'utf8'),originalIDs)
  console.log('PASS rebuild after release, stable IDs, legacy and current data survive receipt expiry')
} finally {
  assert.equal(realpathSync(dir),dir)
  assert.equal(path.dirname(dir),temp)
  assert.ok(path.basename(dir).startsWith('Bridge upgrade-'))
  rmSync(dir,{recursive:true,force:true,maxRetries:5})
}
