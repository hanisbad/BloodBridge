// Compare the shipped Windows SDK modes within each temporary browser profile.
import assert from 'node:assert/strict'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { background } from './background.mjs'
import { runBenchmark, saveReport } from './kit.mjs'
import { portRun, portStats, portReport } from './ports.mjs'
import { report } from './benchmark-report.mjs'

const { values: flags } = parseArgs({ options: {
  ports:{type:'boolean'}, smoke:{type:'boolean'}, quick:{type:'boolean'}, baseline:{type:'boolean'}, browser:{type:'string'}
} })
const names = [...new Set((flags.browser ?? 'chrome,chromium,edge,brave,firefox').split(','))]
const rounds = flags.smoke || flags.quick ? 1 : 4
const cycles = flags.smoke ? 2 : flags.quick ? 8 : flags.ports ? 16 : 25
const batches = flags.smoke ? 1 : flags.quick ? 3 : 6

async function profileRun({ dir, name, round, current, old, binary, checkFiles }) {
  const { exe, product } = binary
  const { result, data } = await background({
    name, exe, folder:path.join(dir, name+'-'+round), project:current.project, config:current.config,
    workload:'benchmark-workload.mjs', settings:{cycles, batches, round, baselineHost:old?.host},
    baseline:old && path.join(old.project,'dist/client.js')
  })
  checkFiles(data, current.host, [...result.oneShot.files, ...result.session.files, ...result.fast.files], false)
  if (old) checkFiles(data, old.host, result.previous.files, true)
  for (const [mode, item] of Object.entries(result)) {
    assert.equal(item.checked, 1 + (cycles + 1) * (mode === 'oneShot' ? 5 : 4) + 8 * batches)
    assert.equal(item.files.length, (cycles+1)*2)
    item.files = item.files.length
    for (const [key, timings] of Object.entries(item.samples)) {
      assert.equal(timings.length, key === 'first' ? 1 : cycles)
      assert.ok(timings.every(t => Number.isFinite(t) && t >= 0))
    }
    for (const width of [1,4]) assert.ok(item.throughput[width] >= 0)
  }
  for (const [mode, item] of Object.entries(result)) {
    const s = summary([item])
    console.log(mode, 'verified', item.checked, 'replies and', item.files, 'files. Ping / save / replay medians (ms)',
      ...[s.ping,s.save128,s.replay].map(item => item.median.toFixed(1)))
  }
  return { name, product, round, modes:result, crossVersionChecked:!!old }
}

function summary(runs) {
  const stats = {}
  for (const kind of Object.keys(runs[0].samples)) {
    const a = runs.flatMap(r => r.samples[kind]).sort((x,y) => x-y)
    const n = a.length
    // Conventional median and nearest-rank p95.
    stats[kind] = { n, median:(a[Math.floor((n-1)/2)] + a[Math.floor(n/2)]) / 2,
      p95:a[Math.ceil(n*0.95)-1], max:a[n-1] }
  }
  for (const width of [1,4]) {
    // A very short smoke run can be below Firefox's timer resolution.
    const elapsed = runs.reduce((sum,r) => sum+r.throughput[width],0)
    stats['callsPerSec' + width] = elapsed ? 1000 * batches * 4 * runs.length / elapsed : null
  }
  return stats
}

const settings = {
  names, rounds, cycles,
  ...(flags.ports ? {repeats:flags.smoke ? 64 : flags.quick ? 128 : 256, filesPerCycle:4} : {batches})
}
const prior = flags.baseline ? (flags.ports ? '0.4.0' : '0.3.0') : undefined
const info = await runBenchmark(settings, {prior}, flags.ports ? portRun : profileRun)
info.summary = {}
for (const name of names) {
  const runs = info.runs.filter(r => r.name === name)
  info.summary[name] = Object.fromEntries(Object.keys(runs[0].modes)
    .map(mode => [mode, (flags.ports ? portStats : summary)(runs.map(r => r.modes[mode]),info)]))
}
const tag = flags.smoke ? 'smoke' : flags.quick ? 'quick' : 'benchmark'
saveReport((flags.ports ? 'ports-' : '') + tag, info, flags.ports ? portReport : report)
