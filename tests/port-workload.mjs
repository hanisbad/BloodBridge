import { direct, wrapper, message, titleFor, verify } from './benchmark-tools.mjs'

export async function measure(sdk, host, {round, cycles, repeats, filesPerCycle, baselineHost}, baseline) {
  const native = direct(host, false)
  const hello = message('bridge.session')
  const response = await native.group([hello])
  verify(response,[hello],host)
  const capability = response[0].data
  if (capability.session !== 1) throw Error('Expected session negotiation')
  const modes = { native, session:wrapper(sdk.createSession(host)) }
  if (baseline) modes.previous = wrapper(baseline.createSession(host))
  if (capability.batch >= 32) {
    modes.nativeBatch = direct(host, true)
    modes.unbatched = wrapper(sdk.createSession(host, {maxInFlight:32, batch:false}))
    modes.fast = wrapper(sdk.connect(host))
  }
  const order = Object.keys(modes)
  const rotate = n => order.map((_,i) => order[(i+n+round)%order.length])
  const result = {}
  const files = []
  try {
    for (const name of order) {
      const mode = modes[name]
      if (name === 'nativeBatch') verify(await mode.group([hello]),[hello],host)
      const pings = Array.from({length:32},()=>message('ping'))
      verify(await mode.group(pings),pings,host)
      result[name] = {checked:32, serial:[], four:[], burst:[], save:[], replay:[]}
    }
    // Aggregate enough calls per sample for coarse browser clocks. Fixtures
    // and application-level verification are deliberately outside all timers.
    for (let i=0; i<=cycles; i++) {
      for (const [key,width] of [['serial',1],['four',4],['burst',32]]) {
        const groups = Array.from({length:repeats/width},() =>
          Array.from({length:width},()=>message('ping')))
        for (const name of rotate(i+width)) {
          const mode = modes[name], stats = result[name]
          if (mode.connected === false) throw Error('Unexpected idle disconnect')
          const replies = []
          const start = performance.now()
          for (const group of groups) replies.push(await mode.group(group))
          const elapsed = performance.now() - start
          for (let j=0; j<groups.length; j++) verify(replies[j],groups[j],host)
          stats.checked += repeats
          if (i) stats[key].push(elapsed)
        }
      }
      for (const name of rotate(i)) {
        const stats = result[name]
        const group = []
        for (let j=0; j<filesPerCycle; j++) {
          const index = i*filesPerCycle + j
          group.push(message('clip.save',{title:titleFor(index,128)}))
        }
        const retry = group.map(q=>({...q, id:crypto.randomUUID()}))
        const start = performance.now()
        const saved = await modes[name].group(group)
        const middle = performance.now()
        const replayed = await modes[name].group(retry)
        const end = performance.now()
        verify(saved,group,host)
        verify(replayed,retry,host,true)
        for (let j=0; j<group.length; j++) {
          if (saved[j].data.path !== replayed[j].data.path) throw Error('Replay changed path')
          files.push({key:group[j].id, path:saved[j].data.path, size:128, index:i*filesPerCycle+j})
        }
        stats.checked += filesPerCycle*2
        if (i) { stats.save.push(middle-start); stats.replay.push(end-middle) }
      }
    }
    // Exercise actual downgrade negotiation separately, outside measured work.
    let fallbackChecked = 0
    if (baselineHost) {
      const fallback = sdk.connect(baselineHost)
      try {
        await fallback.ready()
        const requests = Array.from({length:32},()=>message('ping'))
        verify(await wrapper(fallback).group(requests),requests,baselineHost)
        fallbackChecked = requests.length
      } finally { await fallback.close() }
    }
    return {modes:result, files, batch:capability.batch ?? 0, fallbackChecked}
  } finally {
    for (const mode of Object.values(modes)) await mode.close()
  }
}
