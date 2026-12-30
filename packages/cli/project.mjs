import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { storageBase } from './receipts.mjs'

const kit = import.meta.dirname
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
const read = file => JSON.parse(readFileSync(file,'utf8'))
const idForKey = key => sha(Buffer.from(key, 'base64')).slice(0,32)
  .replace(/./g, digit => 'abcdefghijklmnop'[parseInt(digit,16)])
export const appID = c => 'app_' + sha(c.host).slice(0,20)
export const output = path.join(realpathSync.native(process.cwd()), 'dist')
export const exe = path.join(output,'host.exe')
const stamp = path.join(output,'build.json')
const configDigest = ({host, chromiumId, chromiumKey, firefoxId, edgeId, firefoxData}) =>
  sha(JSON.stringify({host, chromiumId, chromiumKey, firefoxId, edgeId, firefoxData}))
const clientFiles = ['client.js', 'client.d.ts', 'recovery.js', 'recovery.d.ts']
const extensionScripts = ['client.js', 'recovery.js', 'host.js']
const icons = {16:'icon16.png', 32:'icon32.png', 48:'icon48.png', 128:'icon128.png'}
const extensionFiles = ['manifest.json', 'worker.js', ...extensionScripts, ...Object.values(icons)]
const extensionTargets = c => c.chromiumKey ? ['chromium', 'firefox'] : ['firefox']
const firefoxCategories = new Set([
  'none', 'personallyIdentifyingInfo', 'healthInfo', 'financialAndPaymentInfo', 'authenticationInfo',
  'personalCommunications', 'locationInfo', 'browsingActivity', 'websiteContent', 'websiteActivity',
  'searchTerms', 'bookmarksInfo'
])

function validate(c) {
  if (typeof c.host !== 'string' || c.host.length > 100 ||
      !/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/.test(c.host) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./.test(c.host)) throw Error('Invalid dotted native host name')
  if (typeof c.chromiumId !== 'string' || !/^[a-p]{32}$/.test(c.chromiumId))
    throw Error('Expected a 32-letter Chromium ID')
  if (c.edgeId !== undefined && (typeof c.edgeId !== 'string' || !/^[a-p]{32}$/.test(c.edgeId) ||
      c.edgeId === c.chromiumId)) throw Error('Expected a distinct 32-letter Edge ID')
  const data = c.firefoxData
  if (data !== undefined && (!Array.isArray(data) || !data.length || new Set(data).size !== data.length ||
      data.some(name => !firefoxCategories.has(name)) || (data.includes('none') && data.length > 1)))
    throw Error('Check firefoxData. Use named required categories or none by itself.')
  if (c.chromiumKey !== undefined && (typeof c.chromiumKey !== 'string' || !c.chromiumKey ||
      idForKey(c.chromiumKey) !== c.chromiumId)) throw Error('Chromium public key and extension ID disagree')
  if (typeof c.firefoxId !== 'string' || c.firefoxId.length > 160 ||
      !/^([a-z0-9._+-]+@[a-z0-9._-]+|\{[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i.test(c.firefoxId))
    throw Error('Invalid Firefox extension ID')
  return c
}

export function loadProject() {
  if (!existsSync('bloodbridge.json')) throw Error('Run this command from your BloodBridge project')
  return validate(read('bloodbridge.json'))
}

export function init(folder, flags) {
  if (!folder || existsSync(folder)) throw Error('Choose a new, unused project folder')
  const token = randomUUID().replaceAll('-','')
  const chromiumKey = flags['chromium-id'] === undefined
    ? generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'}).toString('base64')
    : undefined
  const config = validate({
    host: flags.host ?? 'local.bridge.app_' + token,
    chromiumId: flags['chromium-id'] ?? idForKey(chromiumKey),
    chromiumKey,
    edgeId: flags['edge-id'],
    firefoxData: (flags['firefox-data'] ?? 'browsingActivity,websiteContent').split(',').map(s => s.trim()),
    firefoxId: flags['firefox-id'] ?? token + '@extension.invalid'
  })
  mkdirSync(path.dirname(path.resolve(folder)), {recursive:true})
  mkdirSync(folder)
  cpSync(path.join(kit,'template'),folder,{recursive:true})
  cpSync(path.join(kit,'bridge'),path.join(folder,'bridge'),{recursive:true})
  copyFileSync(path.join(kit,'LICENSE'),path.join(folder,'bridge','LICENSE'))
  write(path.join(folder,'bloodbridge.json'),config)
  writeIdentity(folder,config)
  // Resolve the worker imports in editors before the first build.
  for (const file of ['client.d.ts', 'recovery.d.ts'])
    copyFileSync(path.join(kit, file), path.join(folder, file))
  writeFileSync(path.join(folder,'host.d.ts'),'declare const host: string\nexport default host\n')
  writeFileSync(path.join(folder,'.gitignore'),'dist/\n.blood/\nhost/identity.blood\nnode_modules/\n')
  console.log('Created',path.resolve(folder),'for',config.host)
  console.log('Next, open the project folder and run npx bloodbridge setup --browser chrome')
  console.log('For a local test without registration, run npx bloodbridge test')
}

function writeIdentity(folder,c) {
  const identity = path.join(folder,'host','identity.blood')
  const header = '// Generated from bloodbridge.json by BloodBridge.\n'
  if (existsSync(identity) && !readFileSync(identity,'utf8').startsWith(header))
    throw Error('Refusing to overwrite an unrelated host/identity.blood')
  const edge = c.edgeId ? ', edge: "' + c.edgeId + '"' : ''
  const fields = 'name: "' + c.host + '", chromium: "' + c.chromiumId + '"' + edge + ', firefox: "' + c.firefoxId + '"'
  writeFileSync(identity, header + 'namespace desktop\n\npriv const APP_ID: str = "' + appID(c) + '"\n\n' +
    'priv fn identity() -> bridge.Host {\n    bridge.Host { ' + fields + ' }\n}\n')
}

// Only remove byte-identical files made by our previous build. Never delete
// a directory or a file named by the config or by the build record.
function retireChromium(hashes) {
  const dir = path.join(output,'chromium')
  if (!existsSync(dir)) return
  if (realpathSync.native(dir).toLowerCase() !== dir.toLowerCase())
    throw Error('Refusing to modify a linked Chromium directory')
  const files = extensionFiles.filter(file=>existsSync(path.join(dir,file)))
  for (const file of files) {
    if (hashes?.[file] !== sha(readFileSync(path.join(dir,file))))
      throw Error('Move the unrecognized dist/chromium/'+file+' aside before switching IDs')
  }
  for (const file of files) unlinkSync(path.join(dir,file))
}

function sourceFiles() {
  const inputs = ['worker.js', 'workspace.blood']
  function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (['node_modules', '.blood', '.git'].includes(entry.name)) continue
      const file = folder + '/' + entry.name
      if (entry.isSymbolicLink()) throw Error('Move linked inputs out of ' + folder + ' before building.')
      if (entry.isDirectory()) visit(file)
      else if (/\.(?:blood|c|cc|cpp|h|hpp|s|asm|lib|obj)$/i.test(file)) inputs.push(file)
    }
  }
  visit('host')
  visit('bridge')
  return inputs.sort()
}

function generatedFiles(c) {
  const files = ['dist/host.exe', 'dist/host.js', ...clientFiles.map(file => 'dist/' + file)]
  for (const browser of extensionTargets(c))
    for (const name of extensionFiles) files.push('dist/' + browser + '/' + name)
  return files
}

function hashes(files) {
  return Object.fromEntries(files.map(file => [file, existsSync(file) ? sha(readFileSync(file)) : null]))
}

function assertCurrent(recorded, actual) {
  // Read only project paths we selected. A build record never supplies paths to open.
  const names = new Set([...Object.keys(recorded), ...Object.keys(actual)])
  const stale = [...names].filter(file => !actual[file] || actual[file] !== recorded[file])
  if (stale.length) throw Error('Changed or missing files: ' + stale.join(', ') + '. Run bloodbridge build first.')
}

function firefoxSettings(c) {
  const settings = { id: c.firefoxId, strict_min_version: c.firefoxData ? '140.0' : '126.0' }
  if (c.firefoxData) settings.data_collection_permissions = { required: c.firefoxData }
  return settings
}

function buildExtension(browser, c) {
  const chromium = browser === 'chromium'
  const dir = path.join(output, browser)
  mkdirSync(dir, { recursive: true })
  const manifest = {
    manifest_version: 3, name: c.host, version: '1.0.0',
    permissions: ['nativeMessaging', 'activeTab'],
    icons,
    action: { default_title: 'Save this page title', default_icon: icons },
    background: chromium ? { service_worker: 'worker.js', type: 'module' } : { scripts: ['worker.js'], type: 'module' }
  }
  if (chromium) manifest.key = c.chromiumKey
  else manifest.browser_specific_settings = { gecko: firefoxSettings(c) }
  write(path.join(dir, 'manifest.json'), manifest)
  for (const file of Object.values(icons)) copyFileSync(path.join(kit, 'icons', file), path.join(dir, file))
  for (const file of extensionScripts) copyFileSync(path.join(output, file), path.join(dir, file))
  copyFileSync('worker.js', path.join(dir, 'worker.js'))
}

export function build(c) {
  mkdirSync(output, { recursive: true })
  const previous = existsSync(stamp) ? read(stamp) : {}
  // Save ownership, but invalidate the old executable before touching any input.
  write(stamp, { chromium: previous.chromium })
  writeIdentity('.', c)
  const inputs = hashes(sourceFiles())
  blood(['build', 'desktop.main', '-o', exe])
  for (const file of clientFiles) copyFileSync(path.join(kit, file), path.join(output, file))
  writeFileSync(path.join(output, 'host.js'), 'export default ' + JSON.stringify(c.host) + '\n')
  if (!c.chromiumKey) retireChromium(previous.chromium)
  for (const target of extensionTargets(c)) buildExtension(target, c)

  const outputs = hashes(generatedFiles(c))
  const chromium = c.chromiumKey && Object.fromEntries(extensionFiles.map(file =>
    [file, outputs['dist/chromium/' + file]]))
  assertCurrent(inputs, hashes(sourceFiles()))
  if (configDigest(c) !== configDigest(loadProject())) throw Error('Configuration changed during the build.')
  write(stamp, { config: configDigest(c), executable: outputs['dist/host.exe'], inputs, outputs, chromium })
  console.log('Built', c.host, 'for', [c.chromiumId, c.edgeId, c.firefoxId].filter(Boolean).join(', '))
  const base = storageBase()
  if (base) console.log('Sample data folder:', path.join(base, appID(c)))
  else console.warn('Set BLOODBRIDGE_DATA_DIR or LOCALAPPDATA before running the sample.')
}

export function checkBuild(c, { allowLegacy = false } = {}) {
  if (!existsSync(stamp) || !existsSync(exe)) throw Error('Run bloodbridge build first')
  const last = read(stamp)
  if (last.config !== configDigest(c)) throw Error('Configuration changed. Run bloodbridge build first.')
  if (!last.inputs || !last.outputs) {
    if (allowLegacy && last.executable === sha(readFileSync(exe))) return
    throw Error('Legacy build record. Run bloodbridge build first.')
  }
  assertCurrent(last.inputs, hashes(sourceFiles()))
  assertCurrent(last.outputs, hashes(generatedFiles(c)))
}

export function toolEnvironment() {
  const env = {...process.env, BLOOD_CC:process.env.BLOOD_CC || 'clang'}
  const key = Object.keys(env).find(k=>k.toLowerCase()==='path') ?? 'PATH'
  env[key] = [
    env[key],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs','Blood','bin'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles,'LLVM','bin')
  ].filter(Boolean).join(path.delimiter)
  return env
}

export function blood(args) {
  try {
    execFileSync('blood',args,{stdio:'inherit',windowsHide:true,
      env:{...toolEnvironment(),BLOOD_NO_VERDICT_CACHE:'1'}})
  } catch (error) {
    if (error.code==='ENOENT') throw Error('Install Blood 0.0.25 or put blood.exe on PATH.')
    const hint = args[0] === 'build' && existsSync(exe)
      ? ' If host.exe is in use, call session.close() or wait for idle shutdown before rebuilding.' : ''
    throw Error('blood '+args[0]+' failed. Check the compiler output above.'+hint)
  }
}
