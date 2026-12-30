#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { encodeFrame, decodeFrame, createClient } from './client.js'
import { receipt, prune } from './receipts.mjs'
import { appID, blood, build, checkBuild, exe, init, loadProject, output, toolEnvironment } from './project.mjs'

const kit = import.meta.dirname
const usage = [
  'bloodbridge init <new-folder> [--host org.example.clips] [--chromium-id ID] [--edge-id ID] [--firefox-id ID] [--firefox-data LIST]',
  'bloodbridge setup --browser edge,brave,firefox',
  'bloodbridge doctor [--browser NAME[,NAME...]]',
  'bloodbridge build | test [--session]',
  'bloodbridge call <op> [JSON|-] [--key KEY] [--browser NAME] [--timeout-ms N]',
  'bloodbridge receipt <key>',
  'bloodbridge prune [--keep N] [--older-than-days N] [--apply]',
  'call runs your handler. Prune previews by default. Applying it ends replay protection for expired keys.',
  'bloodbridge register|verify|unregister --browser chrome|chromium|edge|brave|firefox|all [--dry-run]',
  'Run commands after init from the folder containing bloodbridge.json.',
  'Brave and Chromium use one Windows host registration. Use --dry-run to preview setup.'
].join('\n')

function doctor(c,flags) {
  const env = toolEnvironment()
  for (const [label,tool] of [['Blood','blood'],['C compiler',env.BLOOD_CC]]) {
    let version
    try {
      version = execFileSync(tool,['--version'],{env,encoding:'utf8',timeout:10000,windowsHide:true}).trim().split('\n')[0].trim()
    } catch {
      throw Error('Could not run '+tool+'. Install '+(label==='Blood'?'Blood 0.0.25':'LLVM Clang')+' and check PATH.')
    }
    console.log('PASS',label,version)
  }
  console.log('Host',c.host,'\nChromium ID',c.chromiumId,'\nFirefox ID',c.firefoxId)
  checkBuild(c)
  console.log('PASS host binary and configuration, project sources and extension files match the last build')
  const image = readFileSync(exe)
  const header = image.readUInt32LE(60)
  if (image.readUInt32LE(header) !== 0x4550 || image.readUInt16LE(header+4) !== 0x8664)
    throw Error('Expected a Windows x64 executable in dist/host.exe.')
  if (image.readUInt16LE(header+24+68) !== 2)
    throw Error('Use /SUBSYSTEM:WINDOWS in host/package.blood to prevent console windows.')
  console.log('PASS windowless Windows x64 executable. The browser controls direct launch.')
  if (c.edgeId) console.log('Edge store ID', c.edgeId)
  if (!c.firefoxData) console.warn('Set firefoxData in bloodbridge.json before distributing the Firefox build.')
  else console.log('Firefox data declaration', c.firefoxData.join(', '))
  ping(c)
  if (flags.browser) registration('verify',c,flags)
  else console.log('To check registration, add --browser followed by your browser names.')
}

function callers(c) {
  const names = c.edgeId ? ['chromium', 'edge', 'firefox'] : ['chromium', 'firefox']
  return names.map(browser => [browser[0].toUpperCase() + browser.slice(1), nativeArgs(c, browser)])
}

function ping(c) {
  for (const [kind, args] of callers(c)) {
    const id = randomUUID()
    const input = encodeFrame({v:1,id,op:'ping',idempotency_key:id,payload:{}})
    try {
      const frame = execFileSync(exe,args,{input,windowsHide:true,timeout:10000,maxBuffer:1024*1024+4})
      const reply = decodeFrame(frame)
      if (reply?.v!==1 || reply.id!==id || reply.receipt?.key!==id ||
          reply.ok!==true || reply.data?.host!==c.host || reply.replayed!==false)
        throw Error(reply?.error?.message || 'Unexpected host response')
    } catch (error) {
      throw Error(kind+' native ping failed. Check the caller IDs and ping handler in host/main.blood. '+error.message)
    }
    console.log('PASS '+kind+' native ping (direct stdio, no browser launched)')
  }
}

function nativeArgs(c, browser) {
  if (browser === 'firefox') return [path.join(output,'manifests','firefox',c.host+'.json'),c.firefoxId]
  if (!['chrome','edge','brave','chromium'].includes(browser)) throw Error('Choose one browser for the call.')
  const id = browser === 'edge' && c.edgeId ? c.edgeId : c.chromiumId
  return ['chrome-extension://' + id + '/', '--parent-window=0']
}

function testSession(c) {
  for (const [kind, args] of callers(c)) {
    const requests = ['bridge.session','ping','ping'].map(op => {
      const id = randomUUID()
      return { v:1, id, op, idempotency_key:id, payload:{} }
    })
    const input = Buffer.concat(requests.map(q => encodeFrame(q)))
    const result = execFileSync(exe,args,
      {input,windowsHide:true,timeout:10000,maxBuffer:3*(1024*1024+4)})
    let at = 0, groups = false
    for (const q of requests) {
      if (result.length-at < 4) throw Error(kind+' session ended early. Upgrade the host to bridge.serve.')
      const end = at+4+result.readUInt32LE(at)
      const r = decodeFrame(result.subarray(at,end))
      if (r?.v !== 1 || r.id !== q.id || r.receipt?.key !== q.id || r.ok !== true ||
          r.replayed !== false || r.data?.host !== c.host || (q.op === 'bridge.session' && r.data.session !== 1))
        throw Error(kind+' session check failed. Verify bridge.serve, identity and ping support.')
      if (q.op === 'bridge.session') groups = Number.isInteger(r.data.batch) && r.data.batch >= 2
      at = end
    }
    if (at !== result.length) throw Error(kind+' sent trailing bytes after session pings.')
    console.log('PASS '+kind+' session negotiated, two pings answered, host exited cleanly')
    if (groups) {
      const group = requests.slice(1)
      const input = Buffer.concat([encodeFrame(requests[0]),encodeFrame(group)])
      const frames = execFileSync(exe,args,
        {input,windowsHide:true,timeout:10000,maxBuffer:2*(1024*1024+4)})
      const offset = 4 + frames.readUInt32LE()
      const hello = decodeFrame(frames.subarray(0,offset))
      const replies = decodeFrame(frames.subarray(offset))
      if (!hello.ok || hello.id !== requests[0].id || hello.data?.host !== c.host ||
          hello.data?.session !== 1 || !(hello.data?.batch >= 2) || !Array.isArray(replies) ||
          replies.length !== group.length || !group.every((q,i) => {
            const r = replies[i]
            return r?.v === 1 && r.id === q.id && r.receipt?.key === q.id && r.ok === true &&
              r.replayed === false && r.data?.host === c.host
          })) throw Error(kind+' grouped ping verification failed.')
      console.log('PASS '+kind+' grouped calls with independent response IDs')
    }
  }
}

async function call(c, args) {
  const str = {type:'string'}
  const { values, positionals } = parseArgs({ args, allowPositionals:true,
    options:{ browser:str, key:str, 'timeout-ms':str } })
  if (positionals.length < 1 || positionals.length > 2) throw Error(usage)
  const [op, raw = '{}'] = positionals
  if (op === 'bridge.session') throw Error('Reserved session operation. Use bloodbridge test --session.')
  if (op === 'bridge.status') throw Error('Reserved status operation. Use bloodbridge receipt KEY.')
  const caller = nativeArgs(c,values.browser ?? 'chromium')
  const timeoutMs = Number(values['timeout-ms'] ?? '30000')
  checkBuild(c, { allowLegacy: true })
  let payload
  try { payload = JSON.parse(raw === '-' ? readFileSync(0,'utf8') : raw) }
  catch { throw Error('Expected a JSON object as the second argument or on stdin with -') }
  const client = createClient(c.host,{ timeoutMs, send(_,request) {
    const frame = execFileSync(exe,caller,{input:encodeFrame(request),windowsHide:true,
      timeout:timeoutMs,maxBuffer:1024*1024+4,stdio:['pipe','pipe','pipe']})
    return decodeFrame(frame)
  } })
  try {
    const reply = await client.call(op, payload, {idempotencyKey:values.key})
    console.log(JSON.stringify(reply))
  } catch (e) {
    const code = e.cause?.code === 'ETIMEDOUT' ? 'TIMEOUT' : e.code
    console.error(JSON.stringify({code,message:e.message,id:e.id,idempotencyKey:e.idempotencyKey,
      ambiguous:e.ambiguous}))
    process.exitCode = 1
  }
}

function registration(action,c,flags) {
  const browser = flags.browser
  if (action!=='unregister' && !flags['dry-run']) checkBuild(c)
  const args = ['-NoProfile','-NonInteractive','-File',path.join(kit,'register.ps1'),
    '-Action',action,'-Browser',browser,'-HostName',c.host,'-HostPath',exe,
    '-ManifestDir',path.join(output,'manifests'),'-ChromiumId',c.chromiumId,'-FirefoxId',c.firefoxId]
  if (c.edgeId) args.push('-EdgeId', c.edgeId)
  if (flags['dry-run']) args.push('-DryRun')
  if (flags['test-scope'] !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(flags['test-scope'])) throw Error('Invalid test scope')
    args.push('-RegistryPrefix','Software\\BloodBridgeTest\\'+flags['test-scope'])
  }
  const ps = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  try {
    const result = execFileSync(ps,args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']})
    process.stdout.write(result)
  } catch (err) {
    const reason = err.stderr?.trim().split(/\r?\nAt |\r?\n +\+ /)[0] || err.message
    throw Error(reason + (action==='verify' ? '\nTry npx bloodbridge setup --browser '+browser : ''))
  }
}

function main([command,...args]) {
  if (!command || command === '--help' || command === 'help') return console.log(usage)
  const str = {type:'string'}
  if (command==='init') {
    const {values,positionals} = parseArgs({args,allowPositionals:true,
      options:{host:str,'chromium-id':str,'edge-id':str,'firefox-id':str,'firefox-data':str}})
    if (positionals.length!==1) throw Error(usage)
    return init(positionals[0],values)
  }
  const config = loadProject()
  if (command==='call') return call(config,args)
  if (command==='receipt') {
    if (args.length!==1) throw Error('Use bloodbridge receipt <key>')
    return console.log(JSON.stringify(receipt(appID(config),args[0])))
  }
  if (command==='prune') {
    const {values} = parseArgs({args,options:{keep:str,'older-than-days':str,apply:{type:'boolean'}}})
    return console.log(JSON.stringify(prune(appID(config),values)))
  }
  const registry = ['register','verify','unregister','setup'].includes(command)
  if (!registry && !['doctor','build','test'].includes(command)) throw Error(usage)
  const {values} = parseArgs({args,options:registry || command==='doctor' ? {
    browser:str,...(registry && {'dry-run':{type:'boolean'}}),'test-scope':str
  } : command==='test' ? {session:{type:'boolean'}} : {}})
  if (registry || values.browser!==undefined) {
    const names = (values.browser || '').toLowerCase().split(',').map(s=>s.trim())
    if (!names.every(n=>['chrome','chromium','edge','brave','firefox'].includes(n)) &&
        !(names.length===1 && names[0]==='all'))
      throw Error('Choose a target with --browser chrome,edge,brave,firefox,chromium or all')
    values.browser = [...new Set(names)].join(',')
  }
  if (command==='build') return build(config)
  if (command==='doctor') return doctor(config,values)
  if (command==='test') {
    blood(['check'])
    blood(['test'])
    build(config)
    ping(config)
    if (values.session) testSession(config)
    return
  }
  if (command==='setup') {
    if (values['dry-run']) return registration('register',config,values)
    build(config)
    ping(config)
    registration('register',config,values)
    registration('verify',config,values)
    const names = values.browser.split(',')
    if (names.some(n=>n!=='firefox')) {
      console.log(config.chromiumKey ? 'Load unpacked from '+path.join(output,'chromium') :
        'Import dist/client.js in your existing Chromium extension.')
    }
    if (names.includes('firefox') || names.includes('all'))
      console.log('Firefox temporary add-on manifest',path.join(output,'firefox','manifest.json'))
    console.log('Remove with npx bloodbridge unregister --browser '+values.browser)
    return
  }
  registration(command,config,values)
}

try { await main(process.argv.slice(2)) }
catch (error) { console.error('bloodbridge:',error.message); process.exitCode=1 }
