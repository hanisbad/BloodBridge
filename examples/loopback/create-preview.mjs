import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { prepare } from './transport/variants.mjs'

const root = import.meta.dirname
const cli = path.join(root, 'node_modules/@bloodbridge/cli')
const project = path.join(root, 'echo')
const extension = path.join(project, 'preview')
const init = spawnSync(process.execPath, [path.join(cli, 'cli.mjs'), 'init', 'echo'],
  { cwd: root, windowsHide: true, stdio: 'inherit' })
if (init.error) throw init.error
if (init.status !== 0) process.exit(init.status ?? 1)
prepare(project)
const { host, chromiumKey } = JSON.parse(readFileSync(path.join(project, 'bloodbridge.json')))
mkdirSync(extension)
const icons = {16:'icon16.png', 32:'icon32.png', 48:'icon48.png', 128:'icon128.png'}
for (const file of Object.values(icons)) copyFileSync(path.join(cli, 'icons', file), path.join(extension, file))
for (const file of ['codec.js', 'socket.js', 'connection.mjs'])
  copyFileSync(path.join(root, 'transport', file), path.join(extension, file))
const core = path.join(extension, 'session-core.mjs')
copyFileSync(path.join(cli, 'client.js'), core)
appendFileSync(core, '\nexport {session, strictJSON, snapshotOf, validToken}\n')
copyFileSync(path.join(root, 'worker.js'), path.join(extension, 'worker.js'))
writeFileSync(path.join(extension, 'host.js'), 'export default ' + JSON.stringify(host) + '\n')
writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
  manifest_version: 3,
  name: 'BloodBridge Loopback Preview',
  version: JSON.parse(readFileSync(path.join(cli, 'package.json'))).version,
  key: chromiumKey,
  icons,
  permissions: ['nativeMessaging'],
  action: {default_title: 'Run a 64 KiB echo check'},
  background: {service_worker: 'worker.js', type: 'module'}
}, null, 2) + '\n')
console.log('For this preview, follow README.md and load echo/preview as an unpacked Chromium extension.')
