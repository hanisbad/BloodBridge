import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'

// Windows tar can lose Unicode characters in command-line paths. Node sets
// the working directory, so tar only sees the ASCII package name.
function tar(archive, mode, ...members) {
  return execFileSync('tar', [mode, path.basename(archive), ...members],
    { cwd:path.dirname(archive), windowsHide:true, timeout:120000 })
}

export function archiveEntries(archive) {
  return tar(archive,'-tf').toString('utf8').trim().split(/\r?\n/).sort()
}

export function archiveFile(archive, member) {
  return tar(archive,'-xOf',member)
}

export function extractArchive(archive, dir) {
  const local = path.join(dir,path.basename(archive))
  copyFileSync(archive, local, constants.COPYFILE_EXCL)
  try { tar(local,'-xf') }
  finally { unlinkSync(local) }
}

const pinned = {
  '0.3.0':'481d7dbe5a47d367113ef8b8b3c8ce20debdbfd0c7053c2a4fd3e76d26e96549',
  '0.4.0':'54463044ba5477405110105d0b82bbcf668d041aff28f2744cd309737e69c2a9',
  '0.5.0':'7deb2e3d9eb5840a0b16f6d671d034c5fc06f7a9fcac295fb62b6a0f4bfb26de',
  '0.6.0':'7b53be897e4b0662b822aa291ccf7db1f55a07ee224afacc90f0105005355a7f',
  '0.7.0':'9a5cfead8212918bba1ae0757937bc390ea54853654d231e92cc4705b28754e9'
}

export function checkArchive(archive, version) {
  const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
  assert.equal(actual, pinned[version], 'Use the original ' + version + ' SDK archive')
  return actual
}
