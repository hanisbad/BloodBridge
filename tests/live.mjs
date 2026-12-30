import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { firefoxAction } from './firefox.mjs'

const root = path.resolve(import.meta.dirname,'..')
const vendor = {
  chrome:'Google\\Chrome', chromium:'Chromium', edge:'Microsoft\\Edge', brave:'BraveSoftware\\Brave-Browser', firefox:'Mozilla'
}

export function resolveBrowser(name) {
  if (name === 'chromium') return
  const override = process.env['BLOODBRIDGE_'+name.toUpperCase()+'_EXE']
  const relative = {
    chrome:'Google/Chrome/Application/chrome.exe',
    edge:'Microsoft/Edge/Application/msedge.exe',
    brave:'BraveSoftware/Brave-Browser/Application/brave.exe',
    firefox:'Mozilla Firefox/firefox.exe'
  }[name]
  if (!relative) throw Error('Unknown test browser '+name)
  const candidates = [process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA]
    .filter(Boolean).map(folder=>path.join(folder,relative))
  if (name==='firefox') candidates.push(path.join(root,'.test/vendors/firefox/core/firefox.exe'))
  if (name==='brave') candidates.push(path.join(root,'.test/vendors/brave64/brave.exe'))
  const found = override || candidates.find(file=>existsSync(file))
  if (!found || !path.isAbsolute(found) || !existsSync(found)) {
    throw Error('Missing '+name+'. Set BLOODBRIDGE_'+name.toUpperCase()+'_EXE to the executable path.')
  }
  return found
}

export function assertNoTestKeys(host) {
  assert.match(host,/^org\.example\.test_[a-f0-9]{32}$/)
  const roots = Object.values(vendor)
  const keys = roots.map(v=>'Software\\'+v+'\\NativeMessagingHosts\\'+host)
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    'foreach ($key in ($env:BB_TEST_KEYS -split ";")) { if ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($key)) { throw "Residual key $key" } }'
  ],{windowsHide:true,timeout:15000,env:{...process.env,BB_TEST_KEYS:keys.join(';')}})
}

function savedClip(data,title) {
  const files = readdirSync(data,{recursive:true}).filter(file=>file.endsWith('clip.txt'))
  assert.equal(files.length,1)
  const saved = path.join(data,files[0])
  assert.equal(readFileSync(saved,'utf8'),title)
  const key = path.basename(path.dirname(saved)).slice(2)
  const app = path.dirname(path.dirname(path.dirname(saved)))
  assert.equal(saved, path.join(app,'files','k-'+key,'clip.txt'))
  const receipt = JSON.parse(readFileSync(path.join(app,'receipts','k-'+key,'receipt.json')))
  assert.equal(receipt.result.ok,true)
  assert.equal(receipt.result.data.path,saved)
  return {key,saved}
}

async function chromiumAction({config, env, profile, executablePath, extension, title, op}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(root,'.test','browsers')
  const {chromium} = await import('playwright')
  const context = await chromium.launchPersistentContext(profile,{
    channel:'chromium',executablePath,headless:true,env,
    ignoreDefaultArgs:['--disable-extensions'],
    args:['--enable-unsafe-extension-debugging','--disable-background-networking',
      '--no-first-run','--no-default-browser-check','--disable-background-mode','--disable-sync']
  })
  try {
    context.setDefaultTimeout(15000)
    context.on('console',msg=>{ if (msg.type()==='error') console.log('Browser:',msg.text()) })
    const cdp = await context.browser().newBrowserCDPSession()
    const {id} = await cdp.send('Extensions.loadUnpacked',{path:extension})
    assert.equal(id,config.chromiumId)
    const matches = w=>w.url()==='chrome-extension://'+id+'/worker.js'
    const worker = context.serviceWorkers().find(matches) ??
      await context.waitForEvent('serviceworker',{predicate:matches})
    assert.ok(await worker.evaluate(async () => {
      for (let i=0;i<100;i++) {
        if (chrome.action.onClicked.hasListeners()) return true
        await new Promise(r=>setTimeout(r,50))
      }
      return false
    }),'Service worker did not attach the action listener')
    const page = context.pages()[0]
    await page.route('https://example.test/**',route=>route.fulfill({
      contentType:'text/html; charset=utf-8',body:'<title>'+title+'</title>'}))
    await page.goto('https://example.test/')
    await page.bringToFront()
    if (executablePath?.toLowerCase().endsWith('brave.exe'))
      assert.equal(await page.evaluate(()=>navigator.brave?.isBrave()),true,'Brave browser not detected')
    const before = context.pages().length
    const {targetInfos} = await cdp.send('Target.getTargets',{filter:[{type:'tab'}]})
    const target = targetInfos.find(t=>t.url===page.url())
    assert.ok(target,'No active test tab')
    await cdp.send('Extensions.triggerAction',{id,targetId:target.targetId})
    const badge = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({active:true,lastFocusedWindow:true})
      for(let i=0;i<100;i++) {
        const value=await chrome.action.getBadgeText({tabId:tab.id})
        if (value) return value
        await new Promise(r=>setTimeout(r,100))
      }
    })
    if (badge!=='OK') console.log('Native diagnosis', await worker.evaluate(async host=>{
      try { return await chrome.runtime.sendNativeMessage(host,{v:1,id:'diagnose',op:'ping',payload:{},idempotency_key:'diagnose'}) }
      catch (e) {return e.message}
    },config.host))
    assert.equal(badge,'OK')
    const {key,saved} = savedClip(env.BLOODBRIDGE_DATA_DIR,title)
    const replay = await worker.evaluate(({host,key,title,op})=>chrome.runtime.sendNativeMessage(host,
      {v:1,id:'again',idempotency_key:key,op,payload:{title}}),{host:config.host,key,title,op})
    assert.equal(replay.replayed,true)
    assert.equal(replay.data.path,saved)
    assert.equal(context.pages().length,before)
    assert.equal(page.url(),'https://example.test/')
    return context.browser().version()
  } finally { await context.close() }
}

// Use a unique name registered under just one vendor. Cross-browser fallbacks
// cannot accidentally pick up a Chrome or Chromium registration from a prior run.
export async function runLive({name, dir, project, config, command, env, op}) {
  const executablePath = resolveBrowser(name)
  const args = ['--browser',name]
  const data = path.join(dir,name+'-data')
  const profile = path.join(dir,name+'-profile')
  const extension = path.join(project,'dist',name==='firefox'?'firefox':'chromium')
  const title = name+' • Third-party folder Ω'
  const settings = {env:{...env,BLOODBRIDGE_DATA_DIR:data},config,profile,extension,executablePath,op,title,dir}
  const manifest = path.join(project,'dist','manifests',name==='brave'?'chromium':name,config.host+'.json')
  assertNoTestKeys(config.host)
  assert.ok(!existsSync(manifest))
  try {
    command('register',...args)
    command('verify',...args)
    assert.ok(existsSync(manifest))
    const version = name==='firefox' ? await firefoxAction(settings,()=>savedClip(data,title)) : await chromiumAction(settings)
    savedClip(data,title)
    const mode = name==='firefox' ? 'registered handler via test module' : 'toolbar action'
    const product = executablePath && execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      '(Get-Item -LiteralPath $env:BB_EXE).VersionInfo.ProductVersion'],
      {windowsHide:true,timeout:10000,encoding:'utf8',env:{...env,BB_EXE:executablePath}}).trim()
    console.log('PASS',name,product||version,mode,'native file content, receipt and replay without popup')
  } finally {
    command('unregister',...args)
    assertNoTestKeys(config.host)
    assert.equal(existsSync(manifest),false)
    console.log('PASS',name,'registration removed')
  }
}
