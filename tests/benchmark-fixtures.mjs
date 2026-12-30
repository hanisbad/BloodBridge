import { message } from './benchmark-tools.mjs'

export const width = 64
const encoder = new TextEncoder()
export const rotate = (list, start) => list.map((_, i) => list[(i + start) % list.length])

// Balance positions and predecessors over each block of trials. A simple
// rotation always puts the same SDK immediately after the other.
export function trialOrder(list, trial) {
  const n = list.length
  if (n % 2) throw Error('Expected an even number of modes')
  return list.map((_, i) => {
    const offset = i % 2 ? (i+1)/2 : -i/2
    return list[(trial + offset + n) % n]
  })
}

// Deterministic, distinct payloads with no padding run. Generate once per
// wave, outside timing, and send the same values through every mode.
function sampleText(seed, random) {
  const next = () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return seed >>> 0
  }
  if (random) {
    const input = new Uint32Array(12288)
    for (let i=0; i<input.length; i++) input[i] = next()
    return new Uint8Array(input.buffer).toBase64()
  }
  const records = []
  const actions = ['sync.started','entry.updated','index.saved','document.opened','request.completed','cache.miss']
  const hex = () => next().toString(16).padStart(8,'0')
  for (let i=0; i<420; i++) {
    records.push(JSON.stringify({
      seq:i, at:1798500000000 + next()%86400000, action:actions[next()%actions.length],
      project:'workspace-'+(next()%50), path:'src/'+hex()+'/'+hex()+'.ts',
      duration:next()%10000, trace:hex()+hex()+hex()+hex()
    }))
  }
  return records.join('\n').slice(0,65536)
}

export function makeWave({id, bytes, mixed}, seed) {
  const text = bytes && !mixed ? 'Ω🩸' + 'x'.repeat(bytes - 6) : ''
  const requests = Array.from({length:width}, (_, i) => {
    if (!bytes) return message('ping')
    if (id === 'records' || id === 'random')
      return message('lab.echo', {text:sampleText(seed*width + i+1, id === 'random')})
    if (id === 'nested') {
      const meta = {index:i, tags:['Ω', 'test'], selected:i % 2 === 0, source:null}
      return message('lab.echo', {text:String(i).padStart(2,'0') + text.slice(0,-2), meta})
    }
    if (!mixed) return message('lab.echo', {text})
    // A second, distinct 64 KiB input exercises escaping and dense Unicode.
    const prefix = String(i) + ' 演🌏"\\\n'.repeat(5400)
    return message('lab.echo', {text:prefix + 'x'.repeat(bytes - encoder.encode(prefix).length)})
  })
  const frames = []
  let group = [], size = 1
  for (const request of requests) {
    if (bytes && encoder.encode(request.payload.text).length !== bytes) throw Error('Wrong echo size')
    const n = encoder.encode(JSON.stringify(request)).length + 1
    if (group.length && (group.length === 32 || size + n > 256*1024)) {
      frames.push(group)
      group = []
      size = 1
    }
    group.push(request)
    size += n
  }
  frames.push(group)
  return { requests, frames }
}
