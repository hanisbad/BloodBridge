// Background modules execute inside fresh temporary browser profiles.
// The loopback server collects a single report after the last measured call.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { resolveBrowser } from './live.mjs'
import { connect } from './firefox.mjs'

const root = path.resolve(import.meta.dirname, '..')
process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(root, '.test', 'browsers')
const { chromium } = await import('playwright')
export function binary(name) {
  assert.ok(['chrome','chromium','edge','brave','firefox'].includes(name), 'Unsupported browser ' + name)
  const exe = resolveBrowser(name) ?? chromium.executablePath()
  const product = execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
    '(Get-Item -ErrorAction Stop -LiteralPath $env:BB_EXE).VersionInfo.ProductVersion'],
    { env:{ ...process.env, BB_EXE:exe }, windowsHide:true, timeout:15000, encoding:'utf8' }).trim()
  return { exe, product }
}

async function inFirefox({ exe, profile, env, extension, config, report, timeoutMs, keepProfile }) {
  mkdirSync(profile, { recursive: true })
  writeFileSync(path.join(profile,'user.js'), [
    'user_pref("browser.shell.checkDefaultBrowser",false);',
    'user_pref("browser.aboutwelcome.enabled",false);',
    'user_pref("browser.startup.homepage_override.mstone","ignore");'
  ].join('\n'))
  const child = spawn(exe, ['--headless','--no-remote','--profile',profile,'--remote-debugging-port','0','about:blank'],
    { windowsHide:true, timeout:timeoutMs+40000, env:{ ...env, MOZ_HEADLESS:'1', MOZ_CRASHREPORTER_DISABLE:'1' } })
  const closed = once(child, 'exit')
  let connection
  try {
    connection = await connect(child, closed)
    const { cmd } = connection
    const { capabilities } = await cmd('session.new', { capabilities:{} })
    assert.equal(capabilities.browserName, 'firefox')
    const installed = await cmd('webExtension.install', { extensionData:{ type:'path', path:extension } })
    assert.equal(installed.extension, config.firefoxId)
    const result = await report()
    if (!keepProfile) await cmd('webExtension.uninstall', { extension:installed.extension })
    return result
  } finally {
    if (connection) {
      await connection.cmd('browser.close').catch(() => child.kill())
      connection.socket.close()
    } else child.kill()
    await closed
  }
}

async function inChromium({ name, exe, profile, env, extension, config, report, onBrowser }) {
  const context = await chromium.launchPersistentContext(profile, {
    channel:'chromium', headless:true, executablePath:exe, env,
    ignoreDefaultArgs:['--disable-extensions'],
    args:['--enable-unsafe-extension-debugging','--disable-background-networking',
      '--no-first-run','--no-default-browser-check','--disable-background-mode','--disable-sync']
  })
  try {
    if (name === 'brave') assert.equal(await context.pages()[0].evaluate(() => navigator.brave?.isBrave()), true)
    context.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()) })
    const cdp = await context.browser().newBrowserCDPSession()
    onBrowser(cdp)
    const { id } = await cdp.send('Extensions.loadUnpacked', { path:extension })
    assert.equal(id, config.chromiumId)
    return await report()
  } finally { await context.close() }
}

export async function background({ name, exe, folder, project, config, workload, settings, baseline, reference, restart, modules = [], sample, timeoutMs = 120000 }) {
  const data = path.join(folder, 'data')
  const profile = path.join(folder, 'profile')
  const extension = path.join(folder, 'extension')
  mkdirSync(folder)
  cpSync(path.join(project, 'dist', name === 'firefox' ? 'firefox' : 'chromium'),extension,{recursive:true})
  if (restart) copyFileSync(path.join(extension,'worker.js'), path.join(extension,'starter.js'))
  if (baseline) copyFileSync(baseline,path.join(extension,'baseline.js'))
  if (reference) copyFileSync(reference,path.join(extension,'reference.js'))
  for (const file of modules) copyFileSync(file, path.join(extension, path.basename(file)))
  let browserSession
  let received = Promise.withResolvers()
  const route = '/' + randomUUID()
  const server = createServer(async (req, res) => {
    if (sample && req.method === 'GET' && req.url === route + '/sample') {
      try {
        const result = await sample(browserSession)
        return res.writeHead(200, {
          'Content-Type':'application/json', 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'
        }).end(JSON.stringify(result))
      } catch (error) {
        received.resolve({ error:error.message })
        return res.writeHead(500).end()
      }
    }
    if (req.url !== route) return res.writeHead(404).end()
    if (req.method === 'GET') return res.writeHead(200, {
      'Content-Type':'application/json', 'Cache-Control':'no-store', 'Access-Control-Allow-Origin':'*'
    }).end(JSON.stringify(settings))
    if (req.method !== 'POST') return res.writeHead(405).end()
    try {
      const body = []
      for await (const piece of req) body.push(piece)
      received.resolve(JSON.parse(Buffer.concat(body)))
      res.writeHead(204).end()
    } catch (error) { received.resolve({ error:error.message }); res.writeHead(400).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let timer
  try {
    const target = 'http://127.0.0.1:' + server.address().port + route
    if (sample) settings = { ...settings, snapshot:target + '/sample' }
    for (const file of ['benchmark-tools.mjs', 'benchmark-fixtures.mjs'])
      copyFileSync(path.join(import.meta.dirname, file), path.join(extension, file))
    copyFileSync(path.join(import.meta.dirname, workload), path.join(extension, 'measure.js'))
    writeFileSync(path.join(extension,'worker.js'), [
      'import * as sdk from "./client.js"',
      baseline ? 'import * as baseline from "./baseline.js"' : 'const baseline=undefined',
      reference ? 'import * as reference from "./reference.js"' : 'const reference=undefined',
      'import host from "./host.js"',
      'import {measure} from "./measure.js"',
      'const target = ' + JSON.stringify(target),
      'const send = result => fetch(target,{method:"POST",mode:"no-cors",body:JSON.stringify(result)})',
      'setTimeout(() => fetch(target).then(r=>r.json()).then(options => measure(sdk,host,options,baseline,reference))',
      '  .then(send, e => send({error:e.message,code:e.code,cause:e.cause?.message})), 1000)'
    ].join('\n'))
    const report = async () => {
      timer = setTimeout(() => received.resolve({ error:'Background test timed out for ' + name }), timeoutMs)
      const result = await received.promise
      if (result.error) throw Error(JSON.stringify(result))
      return result
    }
    const launch = name === 'firefox' ? inFirefox : inChromium
    const run = keepProfile => launch({ name, exe, profile, config, extension, report, timeoutMs, keepProfile,
      onBrowser: session => { browserSession = session },
      env:{ ...process.env, BLOODBRIDGE_DATA_DIR:data } })
    if (restart) {
      // Keep the worker and endpoint identical. A returning service worker
      // may run its cached script before picking up changes to the extension.
      const first = await run(true)
      clearTimeout(timer)
      settings = restart(first, data)
      received = Promise.withResolvers()
    }
    return { result:await run(false), data }
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
}
