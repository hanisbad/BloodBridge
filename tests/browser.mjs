import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { root, hosts, fixture, exe, hash } from './fixture.mjs'

process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(root,'.test','browsers')
const { chromium } = await import('playwright')
const f = await fixture()
const ext = path.join(f.dir,'extension')
const prefix = 'org.bloodbridge.test_' + randomBytes(12).toString('hex')
const names = {demo: prefix+'.demo', notes: prefix+'.notes'}
// The handshake checks the compiled name. Build a disposable Notes host under
// the same random identity as its test registration, leaving installed IDs alone.
const notesExe = path.join(f.dir, 'TestNotes.exe')
function buildNotes() {
  const source = path.join(f.dir, 'source')
  mkdirSync(source)
  for (const folder of ['lib/bridge','apps/notes-host'])
    cpSync(path.join(root, folder), path.join(source, folder), { recursive:true })
  const workspace = readFileSync(path.join(root,'workspace.blood'),'utf8')
  writeFileSync(path.join(source,'workspace.blood'), workspace.replace('"apps/demo-host", ', ''))
  for (const file of ['main.blood', 'operations.blood']) {
    const target = path.join(source, 'apps/notes-host', file)
    const code = readFileSync(target,'utf8')
    assert.ok(code.includes(hosts.notes))
    writeFileSync(target, code.replaceAll(hosts.notes, names.notes))
  }
  execFileSync('blood', ['build','notes.main','-o',notesExe], {
    cwd:source, windowsHide:true, timeout:120000,
    env:{...f.env, BLOOD_CC:'clang', Path:path.join(process.env.ProgramFiles,'LLVM','bin')+';'+process.env.Path}
  })
}

const registered = []
let context

// Use disposable names under Chromium so installed host registrations are never replaced.
function registration(action, app) {
  execFileSync('pwsh', ['-NoProfile','-File',path.join(root,'tools/register.ps1'),
    '-Browser','chromium','-Action',action,'-HostName',names[app],'-HostPath',app === 'notes' ? notesExe : exe(hosts[app]),
    '-ManifestDir',path.join(f.dir,'manifests')], {windowsHide:true,timeout:15000})
}

async function submit(page, selector, expected = 'success') {
  await page.click(selector)
  const status = page.locator('#status[data-state="success"], #status[data-state="error"]')
  await status.waitFor()
  const text = await status.textContent()
  assert.equal(await status.getAttribute('data-state'),expected,selector+' returned '+text)
  return text
}

try {
  buildNotes()
  cpSync(path.join(root,'dist','chromium'), ext, {recursive:true})
  writeFileSync(path.join(ext,'hosts.js'), 'export default '+JSON.stringify(names)+'\n')
  if (existsSync(path.join(root,'dist','BloodDM.exe'))) delete f.env.BLOODBRIDGE_DM
  context = await chromium.launchPersistentContext(path.join(f.dir,'profile'), {
    channel:'chromium', headless:true, env:f.env, viewport:{width:360,height:520},
    ignoreDefaultArgs:['--disable-extensions'],
    args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--enable-unsafe-extension-debugging','--no-first-run','--disable-background-networking']
  })
  context.setDefaultTimeout(12000)
  const page = context.pages()[0]
  const errors = []
  page.on('pageerror', err => errors.push(String(err)))
  await page.goto('chrome-extension://'+hosts.chromium+'/popup.html')
  assert.equal(await page.evaluate(()=>chrome.runtime.id),hosts.chromium)
  console.log('Loaded extension in headless',context.browser().version())
  await page.locator('body').screenshot({path:path.join(root,'.test','popup.png')})
  const note = 'BloodBridge 🌏 – saved through Chromium'
  await page.fill('#note',note)
  assert.match(await submit(page,'#save-note','error'),/native host/)
  assert.ok(await page.isHidden('#retry'))
  assert.ok(await page.isEnabled('#browse'))
  assert.equal(await page.inputValue('#note'),note)
  assert.ok(!existsSync(path.join(f.dir,'notes')))
  console.log('PASS failed negotiation leaves draft unsent and no ambiguous retry')
  for (const app of Object.keys(names)) {
    registered.push(app)
    registration('register',app)
  }
  const saved = await submit(page,'#save-note')
  assert.match(saved,/^Note saved · [a-z0-9_-]+$/)
  const id = saved.split(' · ')[1]
  assert.equal(readFileSync(path.join(f.dir,'notes','n-'+id+'.txt'),'utf8'),note)
  await page.reload()
  await page.fill('#note','unfinished draft')
  await page.click('#browse')
  await page.waitForSelector('#reader')
  assert.equal(await page.textContent('#saved-text'),note)
  assert.ok(await page.isHidden('#navigation'))
  await page.click('#back')
  assert.equal(await page.inputValue('#note'),'unfinished draft')
  await submit(page,'#save-note')
  await page.click('#browse')
  await page.waitForSelector('#reader')
  assert.equal(await page.textContent('#saved-text'),'unfinished draft')
  await page.click('#previous')
  await page.locator('#saved-text').getByText(note).waitFor()
  await page.click('#next')
  await page.locator('#saved-text').getByText('unfinished draft').waitFor()
  console.log('PASS note saved, file verified, read after reload, draft preserved and navigation checked')

  if (f.dm) {
    await page.click('#tab-download')
    await page.fill('#url',f.url)
    const download = await submit(page,'#download')
    assert.match(download,/^Download saved to /)
    const bytes = readFileSync(download.slice('Download saved to '.length))
    assert.deepEqual(bytes,f.data)
    assert.equal(f.calls.filter(c=>c==='/sample.bin').length,1)
    console.log('PASS BloodDM download through extension',bytes.length,'bytes SHA-256',hash(bytes))
  } else console.log('SKIP optional download integration. Set BLOODBRIDGE_DM to enable it.')

  await page.click('#tab-ai')
  await page.fill('#prompt','What is BloodBridge?')
  assert.equal(await submit(page,'#ask'),'mock: What is BloodBridge?')
  console.log('PASS prompt through native messaging to mock Ollama')

  // Grant activeTab via Chrome's actual action on a local test tab, with no extra permissions.
  const target = await context.newPage()
  await target.goto(new URL('/test-page',f.url).href)
  await target.bringToFront()
  const browserCDP = await context.browser().newBrowserCDPSession()
  const {targetInfos} = await browserCDP.send('Target.getTargets',{filter:[{type:'tab'}]})
  const targetInfo = targetInfos.find(tab=>tab.url===target.url())
  assert.ok(targetInfo,JSON.stringify(targetInfos))
  await browserCDP.send('Extensions.triggerAction',{id:hosts.chromium,targetId:targetInfo.targetId})
  // The markup can appear before the module has attached the submit handler.
  await page.waitForFunction(()=>{
    const doc = chrome.extension.getViews({type:'popup'})[0]?.document
    return doc?.readyState === 'complete' && !!doc.getElementById('screenshots')?.onsubmit
  },undefined,{polling:100})
  await page.evaluate(() => {
    const popup = chrome.extension.getViews({type:'popup'})[0].document
    popup.getElementById('tab-capture').click()
    popup.getElementById('capture').click()
  })
  const result = await page.waitForFunction(() => {
    const status = chrome.extension.getViews({type:'popup'})[0]?.document.getElementById('status')
    return status?.dataset.state && status.textContent
  },undefined,{polling:100})
  const capture = await result.jsonValue()
  assert.match(capture,/^Screenshot saved to /)
  const png = readFileSync(capture.slice('Screenshot saved to '.length))
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16),360)
  assert.equal(png.readUInt32BE(20),520)
  const pixel = await target.evaluate(async encoded => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + encoded
    await image.decode()
    const canvas = document.createElement('canvas').getContext('2d')
    canvas.drawImage(image,0,0)
    return [...canvas.getImageData(50,100,1,1).data]
  }, png.toString('base64'))
  assert.deepEqual(pixel,[187,8,38,255])
  console.log('PASS toolbar action captured 360x520 PNG with fixture color through native messaging',hash(png))
  assert.deepEqual(errors,[])
} finally {
  try { await context?.close() }
  finally {
    for (const app of registered) registration('unregister',app)
    f.close()
  }
}
