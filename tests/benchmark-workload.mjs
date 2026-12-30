// Runs inside the test extension, once per fresh browser profile.
// Keep automation, reporting, file checks and fixture creation outside call timings.
import { titleFor } from './benchmark-tools.mjs'

function rawPing(host, id) {
  const q = { v: 1, id, op: 'ping', idempotency_key: id, payload: {} }
  if (globalThis.browser?.runtime?.sendNativeMessage)
    return browser.runtime.sendNativeMessage(host, q)
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(host, q, reply => {
      const error = chrome.runtime.lastError
      if (error) reject(Error(error.message))
      else resolve(reply)
    })
  })
}

function workload(client, host, control = false) {
  const samples = { first: [], ping: [], save128: [], save8192: [], replay: [] }
  if (control) samples.raw = []
  const report = { samples, files: [], throughput: {}, checked: 0 }
  async function timed(kind, payload = {}, key, warmup = false) {
    const id = crypto.randomUUID()
    const options = { id, idempotencyKey: key ?? id }
    const op = key ? 'clip.save' : 'ping'
    if (kind !== 'first' && client.connected === false) throw Error('Session disconnected between samples')
    const start = performance.now()
    const result = kind === 'raw' ? await rawPing(host, id) : await client.call(op, payload, options)
    const elapsed = performance.now() - start
    if (!result.ok || result.v !== 1 || result.id !== id ||
        result.receipt?.key !== options.idempotencyKey ||
        result.replayed !== (kind === 'replay') ||
        (key ? !result.data.path : result.data.host !== host))
      throw Error('Unexpected reply for ' + kind + ' ' + id)
    report.checked++
    if (!warmup && samples[kind]) samples[kind].push(elapsed)
    return result.data.path
  }
  async function cycle(i, round) {
    const warm = i === 0
    const small = { title: titleFor(i, 128) }
    const large = { title: titleFor(i, 8192) }
    const a = crypto.randomUUID()
    const b = crypto.randomUUID()
    async function pings() {
      const kinds = control ? ['raw', 'ping'] : ['ping']
      for (const kind of ((i + round) % 2 ? kinds : kinds.reverse()))
        await timed(kind, {}, undefined, warm)
    }
    async function saves() {
      const path = await timed('save128', small, a, warm)
      const bigPath = await timed('save8192', large, b, warm)
      if (await timed('replay', small, a, warm) !== path) throw Error('Replay changed path')
      report.files.push({ key:a, path, size:128, index:i }, { key:b, path:bigPath, size:8192, index:i })
    }
    if ((i + round) % 4 < 2) { await pings(); await saves() }
    else { await saves(); await pings() }
  }
  async function throughput(width, batches) {
    const start = performance.now()
    for (let i = 0; i < batches * 4; i += width)
      await Promise.all(Array.from({ length:width }, () => timed('throughput')))
    report.throughput[width] = performance.now() - start
  }
  return { report, first:() => timed('first'), cycle, throughput }
}

export async function measure(sdk, host, { cycles, batches, round, baselineHost }, baseline) {
  const session = sdk.createSession(host)
  const fast = sdk.connect(host)
  const modes = {
    oneShot:workload(sdk.createClient(host), host, true),
    session:workload(session, host),
    fast:workload(fast, host)
  }
  if (baseline) modes.previous = workload(baseline.createClient(baselineHost), baselineHost)
  // Interleave all modes in one fresh profile. Rotate the first position, including for startup.
  const all = Object.values(modes)
  const rotate = n => all.map((_, i) => all[(i + round + n) % all.length])
  try {
    for (const mode of rotate(0)) await mode.first()
    for (let i = 0; i <= cycles; i++)
      for (const mode of rotate(i)) await mode.cycle(i, round)
    for (const width of (round % 2 ? [4, 1] : [1, 4]))
      for (const mode of rotate(width === 1 ? 0 : 1)) await mode.throughput(width, batches)
    const reports = Object.fromEntries(Object.entries(modes).map(([name, mode]) => [name, mode.report]))
    await Promise.all([session.close(), fast.close()])
    // Cross-version checks happen after all timers have stopped. The file-set
    // comparison on disk also proves the incompatible write never took place.
    if (baseline) {
      const oldPing = await baseline.createClient(host).call('ping', {})
      const newPing = await sdk.createClient(baselineHost).call('ping', {})
      if (oldPing.data.host !== host || newPing.data.host !== baselineHost)
        throw Error('Cross-version one-shot call failed')
      const unsupported = sdk.connect(baselineHost)
      try {
        await unsupported.call('clip.save', {title:'Must never be sent'}, {id:'unsupported'})
        throw Error('Legacy host accepted a session')
      } catch (e) {
        if (e.code !== 'UNSUPPORTED_SESSION' || e.ambiguous || e.id !== 'unsupported') throw e
      } finally { await unsupported.close() }
    }
    return reports
  } finally { await Promise.all([session.close(),fast.close()]) }
}
