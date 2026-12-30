// Show comparable runs individually in the same chart without pooling timings.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { saveChart, summarize } from './compare-report.mjs'

const { positionals, values } = parseArgs({
  allowPositionals:true, options:{ out:{ type:'string' } }
})
if (positionals.length < 2 || !values.out?.endsWith('.html'))
  throw Error('Usage: node tests/compare-runs.mjs first.json second.json --out comparison.html')

const reports = positionals.map(file => JSON.parse(readFileSync(file,'utf8')))
  .sort((a,b) => a.started.localeCompare(b.started))
const latest = reports.at(-1)
const fields = ['version','sdkSHA256','hostOS','cpu','memoryGiB','blood','node','playwright',
  'names','rounds','cycles','writeCycles','firstCycles','cases','sizes']
const dates = new Set()
for (const info of reports) {
  assert.ok(!dates.has(info.started), 'Duplicate run')
  dates.add(info.started)
  for (const key of fields) assert.deepEqual(info[key], latest[key], 'Mismatched '+key)
  assert.equal(info.previous.sdkSHA256, latest.previous.sdkSHA256, 'Mismatched baseline SDK')
  assert.equal(info.previous.version, latest.previous.version)
  assert.equal(!!info.transport, !!latest.transport)
  assert.equal(info.reference?.sdkSHA256, latest.reference?.sdkSHA256, 'Mismatched reference SDK')
  assert.equal(info.reference?.version, latest.reference?.version)
  for (const name of info.names) {
    const profiles = info.runs.filter(run => run.name === name)
    assert.deepEqual(profiles.map(p=>p.round), Array.from({length:info.rounds},(_,i)=>i))
    const product = latest.runs.find(p => p.name === name).product
    assert.ok(profiles.every(p => p.product === product), 'Mismatched browser version for '+name)
    assert.deepEqual(info.summary[name], summarize(profiles,info), 'Stale summary for '+name)
  }
}

saveChart(latest, values.out, reports.slice(0,-1))
