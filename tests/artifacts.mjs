import { archiveFile } from './archives.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { hosts, root } from './fixture.mjs'

const read = file => readFileSync(path.join(root,file))
const client = JSON.parse(read('packages/client/package.json'))
const tgz = path.join(root,'dist','bloodbridge-client-'+client.version+'.tgz')
for (const file of [...client.files,'package.json','README.md','LICENSE']) {
  const packed = archiveFile(tgz,'package/'+file)
  assert.deepEqual(packed,read('packages/client/'+file),file)
}
const cli = JSON.parse(read('packages/cli/package.json'))
assert.equal(cli.version,client.version)
assert.equal(cli.version,JSON.parse(read('package.json')).version)
const archive = path.join(root,'dist','bloodbridge-cli-'+cli.version+'.tgz')
const paths = {
  'LICENSE':'LICENSE', 'register.ps1':'tools/register.ps1',
  'recovery.js':'packages/client/recovery.js', 'recovery.d.ts':'packages/client/recovery.d.ts',
  'client.js':'packages/client/index.js', 'client.d.ts':'packages/client/index.d.ts'
}
for (const file of [...cli.files,'package.json','README.md','LICENSE']) {
  const source = paths[file] ?? (file.startsWith('icons/') ? 'assets/'+path.basename(file) :
    file.startsWith('bridge/') ? 'lib/'+file : 'packages/cli/'+file)
  const packed = archiveFile(archive,'package/'+file)
  assert.deepEqual(packed,read(source),source)
}
for (const browser of ['chromium','firefox']) {
  const dir = 'dist/'+browser+'/'
  const m = JSON.parse(read(dir+'manifest.json'))
  assert.equal(m.manifest_version,3)
  assert.equal(m.version,client.version)
  assert.deepEqual(m.permissions,['activeTab','nativeMessaging'])
  assert.equal(m.host_permissions,undefined)
  if (browser==='chromium') assert.equal(m.key,hosts.key)
  else assert.deepEqual(m.browser_specific_settings.gecko, {
    id:hosts.firefox, strict_min_version:'140.0',
    data_collection_permissions:{required:['browsingActivity','websiteContent','personalCommunications']}
  })
  assert.equal(m.action.default_popup,'popup.html')
  for (const size of [16,32,48,128]) {
    const png = read(dir+m.icons[size])
    assert.deepEqual(png,read('assets/icon'+size+'.png'))
    assert.equal(png.readUInt32BE(16),size)
    assert.equal(png.readUInt32BE(20),size)
  }
  for (const file of ['popup.js','popup.html','popup.css','contract.js']) {
    assert.deepEqual(read(dir+file),read('extensions/'+file))
  }
  assert.deepEqual(read(dir+'client.js'),read('packages/client/index.js'))
  const names = JSON.parse(read(dir+'hosts.js').toString().replace(/^export default /,''))
  assert.deepEqual(names,{demo:hosts.demo,notes:hosts.notes})
}
console.log('PASS package contents and both MV3 builds, host IDs, permissions and client code')
