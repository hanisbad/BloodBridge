// Executed once per fresh extension profile. All SDKs call the same operations
// on separately built hosts. Navigation, startup and checking are outside warm timings.
import { direct, message, titleFor, verify, wrapper } from './benchmark-tools.mjs'
import { makeWave, rotate, trialOrder, width } from './benchmark-fixtures.mjs'

const idleMs = 120000

async function roundTrips(sdk, host, baseline, {oldHost, referenceHost, cases, cycles, round}, reference) {
  const readOnly = ['ping','lab.echo']
  const modes = {
    native:direct(host), packed:direct(host),
    old32:wrapper(baseline.connect(oldHost, {idleMs})),
    old64:wrapper(baseline.connect(oldHost, {idleMs,maxInFlight:64})),
    ...(reference && {
      ref32:wrapper(reference.connect(referenceHost, {idleMs})),
      ref64:wrapper(reference.connect(referenceHost, {idleMs,readOnly}))
    }),
    sdk32:wrapper(sdk.connect(host, {idleMs})),
    sdk64:wrapper(sdk.connect(host, {idleMs,readOnly}))
  }
  const rows = []
  let checked = 0
  try {
    for (const mode of Object.values(modes)) {
      if (mode.ready) await mode.ready()
      else {
        const hello = [message('bridge.session')]
        const response = await mode.group(hello)
        verify(response, hello, host)
        if (response[0].data.batch !== 32) throw Error('Missing batch capability')
        if (reference && response[0].data.compact !== 1) throw Error('Missing compact capability')
      }
    }
    for (let i = 0; i <= cycles; i++) {
      for (const test of rotate(cases, round + i)) {
        const seed = (round * (cycles+1) + i) * test.reps
        const waves = Array.from({length:test.reps}, (_, wave) => makeWave(test, seed+wave))
        const trial = round * cycles + i + cases.indexOf(test)
        for (const name of trialOrder(Object.keys(modes), trial)) {
          const mode = modes[name]
          if (mode.connected === false) throw Error('Unexpected idle disconnect')
          const replies = []
          const start = performance.now()
          for (const {requests,frames} of waves)
            replies.push(await mode.group(requests, name === 'packed' ? frames : undefined))
          const ms = performance.now() - start
          for (const [n,wave] of waves.entries()) {
            const target = name.startsWith('old') ? oldHost : name.startsWith('ref') ? referenceHost : host
            verify(replies[n], wave.requests, target)
            checked += wave.requests.length
          }
          if (i) rows.push({cycle:i, test:test.id, mode:name, ms})
        }
      }
    }
    return {rows, checked}
  } finally {
    for (const mode of Object.values(modes)) await mode.close()
  }
}

function saves(count, size) {
  return Array.from({length:count}, (_, i) => {
    const id = crypto.randomUUID()
    return {op:'clip.save', payload:{title:titleFor(i, size)}, options:{id, idempotencyKey:id}}
  })
}

function checkSaves(requests, replies, size, files) {
  if (replies.length !== requests.length) throw Error('Lost a save')
  for (const [index, request] of requests.entries()) {
    const key = request.options.id
    const r = replies[index]
    if (r?.id !== key || r.v !== 1 || !r.ok || r.receipt.key !== key || r.replayed || !r.data.path)
      throw Error('Invalid save result for ' + key)
    files.push({key, index, size, path:r.data.path})
  }
}

async function writeGroups(client, requests) {
  const results = []
  if (client.groups) {
    for await (const group of client.groups(requests)) {
      results.push(...group.results)
      if (group.stop) break
    }
  } else {
    // Version 0.5 has no iterator. Match the same two bounded waves of 32.
    for (let i = 0; i < requests.length; i += 32) {
      const calls = requests.slice(i, i+32).map(q => client.call(q.op, q.payload, q.options))
      results.push(...await Promise.allSettled(calls))
    }
  }
  return results.map(r => {
    if (r.status !== 'fulfilled') throw r.reason
    return r.value
  })
}

async function writes(sdk, host, baseline, {oldHost, writeCycles, sizes, round}, files) {
  const modes = {
    old:baseline.connect(oldHost, {idleMs}),
    single:sdk.connect(host, {idleMs}),
    pair:sdk.connectWriters(host, {idleMs, ports:2}),
    four:sdk.connectWriters(host, {idleMs})
  }
  const rows = []
  try {
    for (const client of Object.values(modes)) await client.ready()
    for (let i = 0; i <= writeCycles; i++) {
      for (const size of rotate(sizes, round + i)) {
        const trial = round * writeCycles + i + sizes.indexOf(size)
        for (const name of trialOrder(Object.keys(modes), trial)) {
          const requests = saves(width, size)
          const start = performance.now()
          const replies = await writeGroups(modes[name], requests)
          const ms = performance.now() - start
          checkSaves(requests, replies, size, name === 'old' ? files.old : files.current)
          if (i) rows.push({cycle:i, size, mode:name, ms})
        }
      }
    }
    return rows
  } finally {
    for (const client of Object.values(modes)) await client.close()
  }
}

async function firstSave(sdk, host, baseline, {oldHost, firstCycles, round}, files) {
  const rows = []
  for (let i = 1; i <= firstCycles; i++) {
    const trial = round * firstCycles + i
    for (const mode of trialOrder(['oldCold','oldReady','sdkCold','sdkReady'], trial)) {
      const old = mode.startsWith('old')
      const client = old ? baseline.connect(oldHost) : sdk.connect(host)
      const [request] = saves(1, 128)
      try {
        const start = performance.now()
        if (mode.endsWith('Ready')) await client.ready()
        const click = performance.now()
        const reply = await client.call(request.op, request.payload, request.options)
        const end = performance.now()
        rows.push({cycle:i, mode, ms:end-click, totalMs:end-start})
        checkSaves([request], [reply], 128, old ? files.old : files.current)
      } finally {
        await client.close()
      }
    }
  }
  return rows
}

export async function measure(sdk, host, settings, baseline, reference) {
  const echo = await roundTrips(sdk, host, baseline, settings, reference)
  if (settings.transport) return {echo}
  const files = {old:[],current:[]}
  const bulk = await writes(sdk, host, baseline, settings, files)
  const first = await firstSave(sdk, host, baseline, settings, files)
  return {echo, bulk, first, files}
}
