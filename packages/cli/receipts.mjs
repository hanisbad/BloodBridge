// Local tools only. The extension never receives an operation that removes
// receipts. No directory tree is deleted, including when pruning old projects.
import { lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const token = /^[a-z0-9_-]{1,64}$/
const stat = file => lstatSync(file, { throwIfNoEntry:false })
const unchangedPath = file => realpathSync.native(file).toLowerCase() === file.toLowerCase()

export function storageBase() {
  return process.env.BLOODBRIDGE_DATA_DIR ||
    (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'BloodBridge'))
}

function receipts(app) {
  const base = storageBase()?.replaceAll('/', '\\')
  if (!base || !/^[a-z]:\\./i.test(base) ||
      base.slice(3).split('\\').some(p => p.endsWith('.') || p.endsWith(' ') || p.includes(':')))
    throw Error('Use an absolute local data folder without relative segments.')
  const root = path.join(base, app, 'receipts')
  let current = root.slice(0, 3)
  for (const name of root.slice(3).split('\\')) {
    current = path.join(current, name)
    const s = stat(current)
    if (!s) return
    if (!s.isDirectory() || s.isSymbolicLink() || !unchangedPath(current))
      throw Error('Linked or invalid data folder. Refusing receipt access.')
  }
  return root
}

function inspect(root, key) {
  if (!token.test(key)) throw Error('Invalid receipt key.')
  const dir = root && path.join(root, 'k-' + key)
  const folder = dir && stat(dir)
  if (!folder) return { key, state:'missing' }
  if (folder.isSymbolicLink() || !folder.isDirectory() || !unchangedPath(dir))
    return { key, state:'unsafe' }
  const file = path.join(dir, 'receipt.json')
  const s = stat(file)
  if (!s) return { key, state:'pending' }
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || !unchangedPath(file))
    return { key, state:'unsafe' }
  const damaged = { key, state:'damaged' }
  if (!s.size || s.size > 1024 * 1024) return damaged
  let record
  try { record = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(readFileSync(file))) }
  catch { return damaged }
  const r = record?.result
  // Legacy receipts predate the scope fields. Partial or contradictory
  // metadata must never turn a damaged record into a pruning candidate.
  if (!record || typeof record !== 'object' || Array.isArray(record)) return damaged
  if ('key' in record || 'operation' in record || 'caller' in record) {
    if (record.key !== key || typeof record.caller !== 'string' ||
        typeof record.operation !== 'string' || !record.operation || record.operation.length > 64) return damaged
  }
  if (typeof record.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(record.fingerprint) ||
      typeof r?.ok !== 'boolean' || r.replayed !== false ||
      !r.data || typeof r.data !== 'object' || Array.isArray(r.data) ||
      typeof r.error?.code !== 'string' || typeof r.error.message !== 'string' ||
      r.ok !== (r.error.code === '')) return damaged
  if (!r.ok && r.error.code === 'pending') return { key, state:'pending' }
  return { key, state:'completed', result:r, mtimeMs:s.mtimeMs }
}

export function receipt(app, key) {
  return inspect(receipts(app), key)
}

function number(value, flag) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error('Use a nonnegative whole number for --' + flag)
  return Number(value)
}

// Expiration ends deduplication for the affected keys. Only an explicit --apply
// can remove a record. Require an age or count even for an empty data folder.
export function prune(app, flags) {
  if (flags.keep === undefined && flags['older-than-days'] === undefined)
    throw Error('Choose --keep N or --older-than-days N. Preview before adding --apply.')
  const keep = number(flags.keep ?? '0', 'keep')
  const cutoff = Date.now() - number(flags['older-than-days'] ?? '0', 'older-than-days') * 86400000
  const root = receipts(app)
  const eligible = []
  let skipped = 0
  function candidate(key) {
    const record = inspect(root, key)
    if (record.state !== 'completed') return
    const dir = path.join(root, 'k-' + key)
    const entries = readdirSync(dir)
    if (entries.length !== 1 || entries[0] !== 'receipt.json') return
    return { key, dir, mtimeMs:record.mtimeMs }
  }
  for (const name of root ? readdirSync(root) : []) {
    const key = name.slice(2)
    const item = name.startsWith('k-') && token.test(key) && candidate(key)
    if (item) eligible.push(item)
    else skipped++
  }
  eligible.sort((a,b) => b.mtimeMs - a.mtimeMs || a.key.localeCompare(b.key))
  const selected = eligible.slice(keep).filter(item => item.mtimeMs <= cutoff)
  const keys = []
  for (const { key, dir, mtimeMs } of selected) {
    if (flags.apply) {
      if (receipts(app) !== root || candidate(key)?.mtimeMs !== mtimeMs)
        throw Error('Receipt changed during pruning. Inspect key ' + key + ' and rerun the preview.')
      unlinkSync(path.join(dir, 'receipt.json'))
      rmdirSync(dir)
    }
    keys.push(key)
  }
  return { applied:!!flags.apply, keys, skipped, retained:eligible.length-keys.length,
    warning:'Expired keys lose replay protection. Never retry an expired operation automatically.' }
}
