import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync, linkSync, unlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runLive, resolveBrowser } from './live.mjs'
import { archiveEntries, extractArchive } from './archives.mjs'

const root = path.resolve(import.meta.dirname,'..')
const version = JSON.parse(readFileSync(path.join(root,'package.json'))).version
const dist = path.join(root,'dist')
const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')
const list = process.argv.slice(2)
if (list.length && (list[0]!=='--browser' || list.length>2)) throw Error('Use --browser [chrome,chromium,edge,brave,firefox]')
const browsers=list.length ? [...new Set((list[1] || 'chromium').split(','))] : []
for (const browser of browsers) resolveBrowser(browser)
const temp = realpathSync(tmpdir())
const dir = mkdtempSync(path.join(temp,'Bridge consumer Ω-'))
const project = path.join(dir,'clips')
const scope = randomBytes(16).toString('hex')
const host = 'org.example.test_'+scope
const data = path.join(dir,'output')
const env = {...process.env, BLOOD_NO_VERDICT_CACHE:'1', BLOODBRIDGE_DATA_DIR:data,
  BLOOD_CC:'clang', Path:path.join(process.env.ProgramFiles,'LLVM','bin')+';'+process.env.Path}
const options = {windowsHide:true,encoding:'utf8',timeout:60000,env}
const run = (cmd,args,cwd=project) => execFileSync(cmd,args,{...options,cwd,stdio:['ignore','pipe','pipe']})
const cli = path.join(dir,'node_modules','@bloodbridge','cli','cli.mjs')
const command = (...args) => run(process.execPath,[cli,...args])
const json = file => JSON.parse(readFileSync(path.join(project,file)))

function checkFreshness() {
  const files = ['worker.js', 'host/main.blood', 'host/identity.blood', 'bridge/wire.blood', 'bridge/compact.blood',
    'host/added.blood', 'dist/chromium/worker.js', 'dist/chromium/client.js',
    'dist/firefox/worker.js', 'dist/firefox/manifest.json', 'dist/recovery.js', 'dist/host.exe']
  for (const file of files) {
    const target = path.join(project,file)
    const before = existsSync(target) ? readFileSync(target) : undefined
    try {
      if (file === 'dist/firefox/worker.js' || file === 'dist/host.exe') unlinkSync(target)
      else writeFileSync(target,'// changed')
      assert.throws(() => command('doctor'), error =>
        error.message.includes('build first') && (file === 'dist/host.exe' || error.message.includes(file)), file)
      if (file === 'host/main.blood') {
        assert.throws(() => command('call','ping'), /build first/)
        assert.throws(() => command('verify','--browser','chrome'), /build first/)
      }
    } finally {
      if (before) writeFileSync(target,before)
      else unlinkSync(target)
    }
  }
  assert.match(command('doctor'), /PASS Firefox native ping/)
  console.log('PASS doctor caught',files.length,'stale, missing and newly added files and accepted restored inputs')
}

function hasKey(key) {
  const probe = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    'Test-Path -LiteralPath ("HKCU:\\" + $env:BB_PROBE_KEY)'],{...options,env:{...env,BB_PROBE_KEY:key}})
  return probe.trim()==='True'
}

function registerTest() {
  const args = ['--browser','all','--test-scope',scope]
  assert.equal(command('register',...args,'--dry-run').match(/Would register/g).length,4)
  assert.equal(hasKey('Software\\BloodBridgeTest\\'+scope),false)
  try {
    const selected=['--browser','edge,brave,firefox','--test-scope',scope]
    const setup = command('setup',...selected)
    assert.match(setup,/PASS Firefox native ping/)
    assert.equal(setup.match(/verify OK/g).length,3)
    assert.equal(existsSync(path.join(project,'dist','manifests','chrome')),false)
    assert.ok(existsSync(path.join(project,'dist','manifests','chromium',host+'.json')))
    assert.equal(command('doctor',...selected).match(/verify OK/g).length,3)
    command('register',...args)
    assert.equal(command('verify',...args).match(/verify OK/g).length,4)
    const c = json('bloodbridge.json')
    const configPath = path.join(project,'bloodbridge.json')
    try {
      writeFileSync(configPath,JSON.stringify(Object.fromEntries(Object.entries(c).reverse())))
      run(process.execPath,[cli,'verify',...args],path.join(dir,'CLIPS'))
    } finally { writeFileSync(configPath,JSON.stringify(c)) }
    assert.deepEqual(json('dist/manifests/chrome/'+host+'.json').allowed_origins,['chrome-extension://'+c.chromiumId+'/'])
    assert.deepEqual(json('dist/manifests/firefox/'+host+'.json').allowed_extensions,[c.firefoxId])
  } finally {
    command('unregister',...args)
    // Remove only the empty vendor key hierarchy inside our random test namespace.
    execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',String.raw`
      $ErrorActionPreference='Stop'
      if ($env:BB_SCOPE -cnotmatch '^[a-f0-9]{32}$') { throw 'Bad scope' }
      $base='Software\BloodBridgeTest'
      $test=$base+'\'+$env:BB_SCOPE
      $root=[Microsoft.Win32.Registry]::CurrentUser
      $keys=@(Get-ChildItem -LiteralPath ('HKCU:\'+$test) -Recurse | Sort-Object { $_.Name.Length } -Descending)
      foreach ($key in $keys) {
        if (!$key.Name.StartsWith('HKEY_CURRENT_USER\'+$test+'\') -or $key.ValueCount -or $key.SubKeyCount) { throw 'Residual registration' }
        $root.DeleteSubKey($key.Name.Substring('HKEY_CURRENT_USER\'.Length))
      }
      $root.DeleteSubKey($test)
      $parent=$root.OpenSubKey($base)
      if (!$parent.SubKeyCount -and !$parent.ValueCount) { $root.DeleteSubKey($base) }
`],{...options,env:{...env,BB_SCOPE:scope}})
    assert.equal(hasKey('Software\\BloodBridgeTest\\'+scope),false)
  }
  console.log('PASS CLI register, verify, unregister and cleanup for four isolated registration paths for five browsers')
}

try {
  writeFileSync(path.join(dir,'package.json'),'{"name":"third-party","private":true}')
  const zip = path.join(dist,'BloodBridge-SDK-'+version+'-win-x64.zip')
  const kitFiles = archiveEntries(zip)
  const tgz = ['bloodbridge-cli-'+version+'.tgz','bloodbridge-client-'+version+'.tgz']
  assert.deepEqual(kitFiles,['DEVELOPERS.md','LICENSE','README.md',...tgz])
  extractArchive(zip,dir)
  const contents = archiveEntries(path.join(dir,tgz[0]))
  const files = JSON.parse(readFileSync(path.join(root,'packages/cli/package.json'))).files
  assert.deepEqual(contents,
    [...files,'LICENSE','README.md','package.json'].map(file=>'package/'+file).sort())
  run(process.execPath,[npm,'install','--offline','--ignore-scripts','--no-fund','--no-audit',
    ...tgz.map(file=>path.join(dir,file))],dir)
  const client = createRequire(path.join(dir,'package.json'))('@bloodbridge/client')
  const init = (...args)=>run(process.execPath,[npm,'exec','--offline','--','bloodbridge','init',...args],dir)
  init('nested/tools/app','--host',host+'.nested')
  assert.ok(existsSync(path.join(dir,'nested/tools/app/host/identity.blood')))
  init('clips','--host',host)
  run('blood',['check'])
  assert.ok(existsSync(path.join(project,'client.d.ts')))
  assert.ok(existsSync(path.join(project,'host.d.ts')))
  assert.throws(()=>command('doctor'),/build first/)
  assert.throws(()=>command('setup','--browser','edge,invalid'),/Choose a target/)
  assert.throws(()=>run(process.execPath,[cli,'init','clips','--host',host],dir),/unused project folder/)
  const c = json('bloodbridge.json')
  assert.equal(c.host,host)
  assert.ok(c.chromiumKey)
  assert.equal(existsSync(path.join(project,'dist')),false)
  const edgeId = 'abcdefgpabcdefgpabcdefgpabcdefgp'
  assert.throws(()=>init('bad','--chromium-id',edgeId,'--edge-id',edgeId), /distinct/)
  for (const data of ['none,websiteContent','bogus','websiteContent,websiteContent'])
    assert.throws(()=>init('bad','--firefox-data',data), /firefoxData/)
  init('existing','--host',host+'.existing','--chromium-id',c.chromiumId,'--firefox-id',c.firefoxId,
    '--edge-id',edgeId,'--firefox-data','websiteContent')
  const existing = JSON.parse(readFileSync(path.join(dir,'existing','bloodbridge.json')))
  assert.deepEqual(existing,{host:host+'.existing',chromiumId:c.chromiumId,firefoxId:c.firefoxId,
    edgeId,firefoxData:['websiteContent']})
  const existingDir = path.join(dir,'existing')
  const noLocal = {...env}
  for (const key of Object.keys(noLocal)) if (key.toUpperCase()==='LOCALAPPDATA') delete noLocal[key]
  const built = execFileSync(process.execPath,[cli,'build'],{...options,cwd:existingDir,env:noLocal})
  assert.ok(built.includes(data),'Printed the wrong storage directory')
  assert.equal(existsSync(path.join(existingDir,'dist','chromium')),false)
  assert.ok(existsSync(path.join(existingDir,'dist','host.exe')))
  const existingPlan = run(process.execPath,[cli,'register','--browser','chrome','--dry-run'],existingDir)
  assert.ok(existingPlan.includes('chrome-extension://'+c.chromiumId+'/'))
  assert.ok(existingPlan.includes('chrome-extension://'+edgeId+'/'))
  assert.ok(existingPlan.includes(host+'.existing'))
  const existingDoctor = run(process.execPath,[cli,'doctor'],existingDir)
  assert.match(existingDoctor,/PASS Edge native ping/)
  const denied = spawnSync(path.join(existingDir,'dist/host.exe'),['chrome-extension://'+'p'.repeat(32)+'/'],
    {...options,encoding:'buffer',input:client.encodeFrame({v:1,id:'test',op:'ping',idempotency_key:'test',payload:{}})})
  assert.equal(denied.status,2)
  assert.equal(denied.stdout.length,0)
  const gecko = JSON.parse(readFileSync(path.join(existingDir,'dist/firefox/manifest.json'))).browser_specific_settings.gecko
  assert.deepEqual(gecko.data_collection_permissions.required,['websiteContent'])
  assert.equal(gecko.strict_min_version,'140.0')
  console.log('PASS SDK archive installed offline and existing extension ID built without a replacement Chromium extension')
  for (const file of ['worker.js','host/main.blood']) {
    const p=path.join(project,file)
    writeFileSync(p,readFileSync(p,'utf8').replaceAll('clip.save','library.bookmark'))
  }
  run(process.execPath,[npm,'exec','--offline','--','bloodbridge','build'])
  const status=command('doctor')
  assert.match(status,/PASS Blood/)
  assert.match(status,/PASS host/)
  assert.match(status,/PASS windowless Windows x64 executable/)
  checkFreshness()
  const installed = createRequire(path.join(dir,'package.json'))
  assert.equal(typeof installed('@bloodbridge/client/recovery').openJournal,'function')
  assert.equal(typeof client.connectWriters,'function')
  assert.equal(typeof client.createSession,'function')
  const testOutput = command('test','--session')
  assert.match(testOutput,/PASS Chromium native ping/)
  assert.match(testOutput,/PASS Firefox session/)
  assert.match(testOutput,/PASS Chromium session/)
  assert.equal(testOutput.match(/grouped calls with independent response IDs/g).length,2)
  assert.ok(readFileSync(path.join(project,'worker.js'),'utf8').includes('connect(host)'))
  assert.deepEqual(JSON.parse(command('receipt','absent')),{ key:'absent', state:'missing' })
  assert.throws(()=>command('prune','--apply'),/--keep|--older-than-days/)
  assert.equal(existsSync(data),false,'ping created user data')
  console.log('PASS CLI doctor, fresh tests, one-shot, session and grouped pings per caller')
  const answer = (...args)=>JSON.parse(command('call',...args))
  const lookup = key=>JSON.parse(command('receipt',key))
  assert.equal(answer('ping','--browser','firefox').data.host,c.host)
  assert.throws(()=>command('call','bridge.session'),/reserved/i)
  assert.throws(()=>command('call','library.bookmark','not JSON'),/JSON/)
  assert.throws(()=>command('receipt','../outside'),/key/i)
  const bookmark=title=>JSON.stringify({title})
  const firstClip=answer('library.bookmark',bookmark('اختبار Ω'),'--key','old')
  assert.equal(readFileSync(firstClip.data.path,'utf8'),'اختبار Ω')
  assert.equal(firstClip.replayed,false)
  const again=JSON.parse(execFileSync(process.execPath,[cli,'call','library.bookmark','-','--key','old','--browser','firefox'],
    {...options,cwd:project,input:bookmark('اختبار Ω')}))
  assert.equal(again.replayed,true)
  assert.equal(again.data.path,firstClip.data.path)
  assert.throws(()=>command('call','library.bookmark',bookmark('changed'),'--key','old'),/key_conflict/)
  assert.equal(lookup('old').result.data.path,firstClip.data.path)
  const app = path.dirname(path.dirname(path.dirname(firstClip.data.path)))
  const receiptFolder=key=>path.join(app,'receipts','k-'+key)
  const receiptFile=key=>path.join(receiptFolder(key),'receipt.json')
  assert.equal(firstClip.data.path,path.join(app,'files','k-old','clip.txt'))
  const weekAgo=new Date(Date.now()-7*86400000)
  utimesSync(receiptFile('old'),weekAgo,weekAgo)
  answer('library.bookmark',bookmark('recent'),'--key','recent')
  mkdirSync(receiptFolder('pending'))
  mkdirSync(receiptFolder('broken'))
  writeFileSync(receiptFile('broken'),'{"oops":')
  mkdirSync(receiptFolder('legacy'))
  const record = JSON.parse(readFileSync(receiptFile('old')))
  writeFileSync(receiptFile('legacy'),JSON.stringify({fingerprint:record.fingerprint, result:record.result}))
  mkdirSync(receiptFolder('wrong_key'))
  writeFileSync(receiptFile('wrong_key'),JSON.stringify(record))
  assert.equal(lookup('wrong_key').state,'damaged')
  writeFileSync(path.join(receiptFolder('legacy'),'clip.txt'),'keep me')
  assert.equal(lookup('pending').state,'pending')
  assert.equal(lookup('broken').state,'damaged')
  assert.equal(lookup('legacy').state,'completed')
  const outside = path.join(dir,'external')
  mkdirSync(outside)
  writeFileSync(path.join(outside,'receipt.json'),readFileSync(receiptFile('old')))
  mkdirSync(receiptFolder('hard'))
  linkSync(path.join(outside,'receipt.json'),receiptFile('hard'))
  const pendingReceipt=JSON.parse(readFileSync(receiptFile('old'),'utf8'))
  pendingReceipt.key='uncertain'
  pendingReceipt.result.ok=false
  pendingReceipt.result.error={code:'pending',message:'Outcome unknown'}
  mkdirSync(receiptFolder('uncertain'))
  writeFileSync(receiptFile('uncertain'),JSON.stringify(pendingReceipt))
  assert.equal(lookup('uncertain').state,'pending')
  symlinkSync(outside,receiptFolder('link'),'junction')
  try {
    assert.equal(lookup('link').state,'unsafe')
    assert.equal(lookup('hard').state,'unsafe')
    const preview=JSON.parse(command('prune','--keep','1'))
    assert.equal(preview.applied,false)
    assert.deepEqual(preview.keys,['old'])
    assert.equal(lookup('old').state,'completed')
    assert.throws(()=>command('prune','--keep','-1','--apply'))
    assert.throws(()=>command('prune','--keep','no','--apply'))
    const removed=JSON.parse(command('prune','--older-than-days','3','--apply'))
    assert.deepEqual(removed.keys,['old'])
    assert.equal(removed.applied,true)
    assert.equal(lookup('old').state,'missing')
    assert.equal(lookup('recent').state,'completed')
    assert.equal(lookup('pending').state,'pending')
    assert.equal(lookup('broken').state,'damaged')
    assert.ok(existsSync(path.join(outside,'receipt.json')))
    assert.ok(existsSync(receiptFile('uncertain')))
    assert.ok(existsSync(receiptFile('wrong_key')))
    assert.ok(existsSync(receiptFile('hard')))
    assert.ok(existsSync(receiptFile('legacy')))
    assert.equal(readFileSync(path.join(receiptFolder('legacy'),'clip.txt'),'utf8'),'keep me')
    assert.throws(()=>command('call','library.bookmark',bookmark('replace'),'--key','old'),/output_unavailable/)
    assert.equal(readFileSync(firstClip.data.path,'utf8'),'اختبار Ω')
  } finally { unlinkSync(receiptFolder('link')) }
  const alias = path.join(app,'files','k-linked')
  symlinkSync(outside,alias,'junction')
  try {
    assert.throws(()=>answer('library.bookmark',bookmark('unsafe'),'--key','linked'),/output_unavailable/)
    assert.equal(existsSync(path.join(outside,'clip.txt')),false)
  } finally { unlinkSync(alias) }
  // A file obstructing a directory must fail closed. No partial output may be created.
  const badRoot = path.join(dir,'blocked')
  writeFileSync(badRoot,'preserved')
  const blocked = spawnSync(process.execPath,[cli,'call','library.bookmark',bookmark('blocked'),'--key','blocked'],
    {...options,cwd:project,env:{...env,BLOODBRIDGE_DATA_DIR:path.join(badRoot,'data')}})
  assert.equal(blocked.status,1)
  assert.equal(JSON.parse(blocked.stderr).code,'storage_error')
  assert.equal(readFileSync(badRoot,'utf8'),'preserved')
  console.log('PASS CLI custom operation, UTF-8 stdin, replay, conflict, receipt lookup, safe pruning, hard link, junction and blocked path guards')
  const gates = ['check','lint','test'].map(gate=>run('blood',[gate]).trim())
  assert.match(gates[2],/executed=[1-9]/)
  console.log('PASS locally installed SDK, independent Blood workspace:',gates.join(', '))
  const chromium = json('dist/chromium/manifest.json')
  for (const browser of ['chromium','firefox']) {
    const manifest = json('dist/'+browser+'/manifest.json')
    assert.deepEqual(manifest.icons,manifest.action.default_icon)
    for (const size of [16,32,48,128]) {
      assert.deepEqual(readFileSync(path.join(project,'dist',browser,manifest.icons[size])),
        readFileSync(path.join(root,'assets','icon'+size+'.png')))
    }
  }
  assert.equal(chromium.action.default_popup,undefined)
  assert.equal(chromium.background.service_worker,'worker.js')
  assert.deepEqual(json('dist/firefox/manifest.json').browser_specific_settings.gecko,{
    id:c.firefoxId,strict_min_version:'140.0',
    data_collection_permissions:{required:['browsingActivity','websiteContent']}
  })
  assert.deepEqual(json('dist/firefox/manifest.json').background.scripts,['worker.js'])
  const exe = path.join(project,'dist','host.exe')
  const binary = readFileSync(exe)
  assert.equal(binary.readUInt16LE(binary.readUInt32LE(60)+24+68),2,'Host must use Windows GUI subsystem')
  function send(name, request, caller = 'chrome-extension://'+c.chromiumId+'/') {
    assert.equal(name,host)
    const p = spawnSync(exe,[caller],{...options,encoding:'buffer',input:client.encodeFrame(request)})
    if (p.error) throw p.error
    if (caller==='chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/') {
      assert.equal(p.status,2)
      assert.equal(p.stdout.length,0)
      return
    }
    assert.equal(p.status,0,p.stderr.toString())
    return client.decodeFrame(p.stdout)
  }
  const clean = path.join(dir,'Desktop installation Ω')
  mkdirSync(clean)
  const standalone = path.join(clean,'host.exe')
  copyFileSync(exe, standalone)
  const system = process.env.SystemRoot
  const isolated = { SystemRoot:system, Path:path.join(system,'System32'), TEMP:clean, TMP:clean,
    BLOODBRIDGE_DATA_DIR:path.join(clean,'app data') }
  const direct = client.createClient(host, {send:(_,request) => client.decodeFrame(execFileSync(standalone,
    ['chrome-extension://'+c.chromiumId+'/', '--parent-window=0'], {
      env:isolated, cwd:clean, input:client.encodeFrame(request), timeout:15000, windowsHide:true
    }))})
  const installedSave = await direct.call('library.bookmark',{title:'Minimal PATH'},{idempotencyKey:'isolated'})
  assert.equal(readFileSync(installedSave.data.path,'utf8'),'Minimal PATH')
  assert.equal(await direct.status('library.bookmark','isolated'),'recorded_success')
  console.log('PASS standalone executable, Unicode installation path and system-only PATH save and lookup')
  const desktop = client.createClient(host,{send})
  const payload = {title:'SDK reader'}
  const first = await desktop.call('library.bookmark',payload,{idempotencyKey:'item'})
  assert.equal(readFileSync(first.data.path,'utf8'),payload.title)
  assert.equal((await desktop.call('library.bookmark',payload,{idempotencyKey:'item'})).replayed,true)
  await assert.rejects(desktop.call('library.bookmark',{title:5}),{code:'bad_payload'})
  await assert.rejects(desktop.call('note.save',{text:'wrong app'}),{code:'unknown_op'})
  send(host,{v:1,op:'library.bookmark',id:'wrong',idempotency_key:'x',payload},'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/')
  console.log('PASS installed client, Windows subsystem host, app-defined operation, replay, wrong caller and operation rejection')
  registerTest()
  for (const name of browsers)
    await runLive({name,dir,project,config:c,command,env,op:'library.bookmark'})
  if (browsers.length) {
    const {runSessions} = await import('./sessions.mjs')
    await runSessions({browsers,dir,project,config:c,command,op:'library.bookmark'})
  }
  // Keep user files in dist, but never leave an old extension loadable after switching IDs.
  const kept = path.join(project,'dist/chromium/keep.txt')
  writeFileSync(kept,'user data')
  const switched = {...c,chromiumId:'abcdefghijklmnopabcdefghijklmnop'}
  delete switched.chromiumKey
  writeFileSync(path.join(project,'bloodbridge.json'),JSON.stringify(switched))
  const workerPath = path.join(project,'dist/chromium/worker.js')
  const workerSource = readFileSync(workerPath,'utf8')
  writeFileSync(workerPath,'// manually edited')
  assert.throws(()=>command('build'),/unrecognized dist\/chromium\/worker.js/)
  assert.equal(readFileSync(workerPath,'utf8'),'// manually edited')
  writeFileSync(workerPath,workerSource)
  command('build')
  assert.equal(existsSync(path.join(project,'dist/chromium/manifest.json')),false)
  assert.equal(readFileSync(kept,'utf8'),'user data')
  writeFileSync(path.join(project,'host/main.blood'),'bad syntax')
  assert.throws(()=>command('build'))
  assert.throws(()=>command('verify','--browser','chrome','--test-scope',scope),/build first/)
  console.log('PASS nested init, pre-build check, config order, ID switch, user file preservation and failed rebuild guard')
} finally {
  assert.equal(path.dirname(realpathSync(dir)),temp)
  assert.equal(realpathSync(dir),dir)
  assert.ok(path.basename(dir).startsWith('Bridge consumer Ω-'))
  rmSync(dir,{recursive:true,force:true,maxRetries:4})
}
