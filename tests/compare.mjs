import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { background } from './background.mjs'
import { runBenchmark, saveReport } from './kit.mjs'
import { report, saveChart, summarize } from './compare-report.mjs'

const {values:flags} = parseArgs({ options:{
  smoke:{type:'boolean'}, quick:{type:'boolean'}, browser:{type:'string'}, transport:{type:'boolean'}
}})
const names = [...new Set((flags.browser ?? 'chrome,edge,brave,firefox,chromium').split(','))]
const settings = {
  names, transport:!!flags.transport,
  rounds:flags.quick || flags.smoke ? 1 : flags.transport ? 3 : 4,
  cycles:flags.smoke ? 1 : flags.quick ? 4 : flags.transport ? 8 : 10,
  writeCycles:flags.smoke ? 1 : flags.quick ? 2 : 5,
  firstCycles:flags.smoke ? 1 : flags.quick ? 3 : 7,
  cases:[
    {id:'ping',bytes:0,reps:8},
    {id:'small',bytes:128,reps:4},
    {id:'medium',bytes:4096,reps:2},
    {id:'large',bytes:65536,reps:1},
    {id:'nested',bytes:65536,reps:1},
    {id:'mixed',bytes:65536,reps:1,mixed:true}
  ],
  sizes:[128,8192]
}

if (settings.transport) {
  settings.cases.push({id:'records',bytes:65536,reps:1}, {id:'random',bytes:65536,reps:1})
  settings.writeCycles = settings.firstCycles = 0
  settings.sizes = []
}

// Only the disposable hosts have this handler. It echoes the decoded object
// through normal Blood serialization. All versions use the same handler.
function prepare(project) {
  const file = path.join(project,'host/main.blood')
  const source = readFileSync(file,'utf8')
  const marker = '    if q.op == "ping" {'
  assert.ok(source.includes(marker))
  const echo = '    if q.op == "lab.echo" { return bridge.Reply { ok: true, data: q.payload.clone() } }'
  writeFileSync(file,source.replace(marker, echo+'\n'+marker))
}

async function profile({dir,name,round,current,old,middle,binary,checkFiles}) {
  const {exe,product} = binary
  const {result,data} = await background({
    name, exe, folder:path.join(dir,name+'-'+round), project:current.project, config:current.config,
    workload:'compare-workload.mjs', timeoutMs:240000, baseline:path.join(old.project,'dist/client.js'),
    reference:middle && path.join(middle.project,'dist/client.js'),
    settings:{ ...settings, round, oldHost:old.host, referenceHost:middle?.host }
  })
  const perCycle = settings.cases.reduce((n,test) => n + 64*test.reps, 0)
  assert.equal(result.echo.checked, (settings.cycles+1)*(middle ? 8 : 6)*perCycle)
  const run = {name, product, round, checked:result.echo.checked, echo:result.echo.rows}
  const series = metrics => Object.entries(metrics).map(([mode,n]) =>
    mode+' '+(n.rate ? Math.round(n.rate)+'/s' : n.median.toFixed(1)+'ms')).join(', ')
  if (settings.transport) {
    const summary = summarize([run],settings)
    console.log('PASS',run.checked,'pings and echoes including warmup')
    for (const key of ['ping','large','records','random']) console.log(key,series(summary[key]))
    return run
  }
  const bulk = 64 * (settings.writeCycles+1) * settings.sizes.length
  const first = settings.firstCycles * 2
  assert.equal(result.files.old.length, bulk + first)
  assert.equal(result.files.current.length, 3*bulk + first)
  const caller = name === 'firefox' ? current.config.firefoxId : 'chrome-extension://'+current.config.chromiumId+'/'
  checkFiles(data, old.host, result.files.old, false)
  checkFiles(data, current.host, result.files.current, false, caller)
  const files = result.files.current.length + result.files.old.length
  Object.assign(run, {files, bulk:result.bulk, first:result.first})
  const summary = summarize([run],settings)
  console.log('PASS',files,'files and receipts,',run.checked,'pings and echoes including warmup')
  console.log('64 KiB',series(summary.large))
  console.log('64 writes of 128 B',series(summary.write128))
  return run
}

const reference = settings.transport ? '0.6.0' : undefined
const info = await runBenchmark(settings, {prior:'0.5.0',reference,prepare}, profile)
info.summary = Object.fromEntries(names.map(name =>
  [name,summarize(info.runs.filter(r => r.name === name), settings)]))
const tag = (settings.transport ? 'transport' : 'compare') + (flags.smoke ? '-smoke' : flags.quick ? '-quick' : '')
const out = saveReport(tag, info, report)
saveChart(info, out.slice(0,-5)+'.html')
