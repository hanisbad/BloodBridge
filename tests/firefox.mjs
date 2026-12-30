import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

// WebDriver BiDi runs stock Firefox with an isolated profile, no driver install.
export async function connect(child, closed) {
  let log=''
  const address = await new Promise((resolve,reject)=>{
    for (const pipe of [child.stdout,child.stderr]) pipe.on('data',chunk=>{
      log=(log+chunk.toString()).slice(-4096)
      const found=log.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)\s/)
      if (found) resolve(found[1]+'/session')
    })
    closed.then(()=>reject(Error('Firefox exited before startup. '+log)),reject)
  })
  const socket = new WebSocket(address)
  await once(socket,'open',{signal:AbortSignal.timeout(10000)})
  let seq=0
  const pending = new Map()
  socket.onmessage=({data})=>{
    const m=JSON.parse(data)
    if (m.type==='event') {
      if (m.params.level==='error') console.error(m.params.text)
      return
    }
    const task=pending.get(m.id)
    if (!task) return
    if (m.error) task.reject(Error(m.message))
    else task.resolve(m.result)
  }
  socket.onclose=()=>{ for (const {reject} of pending.values()) reject(Error('Firefox disconnected')) }
  async function cmd(method,params={}) {
    const id=++seq
    const {promise,resolve,reject}=Promise.withResolvers()
    pending.set(id,{resolve,reject})
    const timer=setTimeout(()=>reject(Error('Firefox timed out on '+method)),12000)
    try {
      socket.send(JSON.stringify({id,method,params}))
      return await promise
    } finally {clearTimeout(timer);pending.delete(id)}
  }
  return {cmd,socket}
}

export async function firefoxAction({dir,env,profile,executablePath,extension,title,op,config},savedClip) {
  mkdirSync(profile)
  writeFileSync(path.join(profile,'user.js'),[
    'user_pref("browser.shell.checkDefaultBrowser",false);',
    'user_pref("browser.aboutwelcome.enabled",false);',
    'user_pref("browser.startup.homepage_override.mstone","ignore");'
  ].join('\n'))

  // BiDi can install a temporary add-on but cannot click its toolbar button.
  // An extra module invokes the actual registered handler with a fixture title.
  // Keep the generated worker, caller IDs and permission list unchanged.
  const copy=path.join(dir,'firefox-extension')
  cpSync(extension,copy,{recursive:true})
  const manifestFile=path.join(copy,'manifest.json')
  const manifest=JSON.parse(readFileSync(manifestFile))
  manifest.background.scripts.push('verify.js')
  writeFileSync(manifestFile,JSON.stringify(manifest))

  const route='/'+randomUUID()
  const report=Promise.withResolvers()
  const server=createServer(async (req,res)=>{
    if (req.method!=='POST' || req.url!==route) return res.writeHead(404).end()
    try {
      let body=''
      for await (const chunk of req) body+=chunk
      report.resolve(JSON.parse(body))
      res.writeHead(204).end()
    } catch(err) {report.reject(err);res.writeHead(400).end()}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const endpoint='http://127.0.0.1:'+server.address().port+route
  writeFileSync(path.join(copy,'verify.js'),[
    'import {createClient} from "./client.js"',
    'import host from "./host.js"',
    'const desktop=createClient(host)',
    'const {op,title,endpoint}='+JSON.stringify({op,title,endpoint}),
    'let result',
    'try {',
    '  const {saveTitle}=await import("./worker.js")',
    '  if (!saveTitle || !browser.action.onClicked.hasListener(saveTitle)) throw Error("Missing action listener")',
    '  const [tab]=await browser.tabs.query({active:true,currentWindow:true})',
    '  const first=await saveTitle({id:tab.id,title})',
    '  const badge=await browser.action.getBadgeText({tabId:tab.id})',
    '  const options={idempotencyKey:first.receipt.key}',
    '  const second=await desktop.call(op,{title},options)',
    '  const conflict=await desktop.call(op,{title:title+"!"},options).catch(e=>e.code)',
    '  const unknown=await desktop.call("diagnostic",{}).catch(e=>e.code)',
    '  result={id:browser.runtime.id,badge,first,second,conflict,unknown}',
    '} catch(e) {result={error:e.message,code:e.code,cause:e.cause?.message}}',
    'await fetch(endpoint,{method:"POST",mode:"no-cors",body:JSON.stringify(result)})'
  ].join('\n'))
  const child=spawn(executablePath,['--headless','--no-remote','--profile',profile,
    '--remote-debugging-port','0','about:blank'],{
    windowsHide:true,timeout:55000,env:{...env,MOZ_HEADLESS:'1',MOZ_CRASHREPORTER_DISABLE:'1'}
  })
  const closed=once(child,'exit')
  let connection,timer
  try {
    connection=await connect(child,closed)
    const {cmd}=connection
    const {capabilities}=await cmd('session.new',{capabilities:{}})
    assert.equal(capabilities.browserName,'firefox')
    await cmd('session.subscribe',{events:['log.entryAdded']})
    const {contexts}=await cmd('browsingContext.getTree')
    const {extension:installed}=await cmd('webExtension.install',{extensionData:{type:'path',path:copy}})
    assert.equal(installed,config.firefoxId)
    timer=setTimeout(()=>report.reject(Error('Firefox did not return the extension report')),15000)
    const result=await report.promise
    assert.equal(result.id,config.firefoxId,JSON.stringify(result))
    const clip=savedClip()
    assert.equal(result.badge,'OK')
    assert.equal(clip.key,result.first.receipt.key)
    assert.equal(result.first.replayed,false)
    assert.equal(result.second.replayed,true)
    assert.notEqual(result.first.id,result.second.id)
    assert.equal(result.first.data.path,clip.saved)
    assert.equal(result.second.data.path,clip.saved)
    assert.equal(result.conflict,'key_conflict')
    assert.equal(result.unknown,'unknown_op')
    assert.equal((await cmd('browsingContext.getTree')).contexts.length,contexts.length)
    await cmd('webExtension.uninstall',{extension:installed})
    return capabilities.browserVersion
  } finally {
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    if (connection) {
      await connection.cmd('browser.close').catch(()=>{})
      connection.socket.close()
    } else child.kill()
    await closed
  }
}
