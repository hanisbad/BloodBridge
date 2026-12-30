import assert from 'node:assert/strict'
import path from 'node:path'
import { background } from './background.mjs'

export async function portRun({dir, name, round, current, old, binary, info, checkFiles}) {
  const {exe, product} = binary
  const {cycles, repeats, filesPerCycle} = info
  const {result,data} = await background({
    name, exe, folder:path.join(dir,name+'-'+round),project:current.project,config:current.config,
    workload:'port-workload.mjs', timeoutMs:240000, settings:{round,cycles,repeats,filesPerCycle,baselineHost:old?.host},
    baseline:old && path.join(old.project,'dist/client.js')
  })
  const {files, modes, batch, fallbackChecked} = result
  assert.ok(modes.session && modes.native)
  if (old) assert.ok(modes.previous)
  assert.equal(batch,32)
  assert.ok(modes.fast && modes.nativeBatch && modes.unbatched)
  assert.equal(fallbackChecked,old ? 32 : 0)
  if (fallbackChecked) console.log('PASS connect on archived host,',fallbackChecked,'verified pings')
  assert.equal(files.length,(cycles+1)*filesPerCycle*Object.keys(modes).length)
  checkFiles(data,current.host,files,false)
  for (const [mode,run] of Object.entries(modes)) {
    assert.equal(run.checked,32+(cycles+1)*(repeats*3+filesPerCycle*2))
    const s = portStats([run],info)
    console.log(mode,run.checked,'checked. Pings/s at widths 1, 4, 32 / ms per save',
      ...[s.serial,s.four,s.burst].map(x=>Math.round(x.perSec)),s.save.meanMs.toFixed(2))
  }
  return {name,round,product,modes,batch,fallbackChecked,files:files.length}
}

export function portStats(runs,info) {
  const out = {}
  for (const kind of ['serial','four','burst','save','replay']) {
    const durations = runs.flatMap(run=>run[kind]).sort((a,b)=>a-b)
    assert.equal(durations.length,runs.length*info.cycles)
    assert.ok(durations.every(n=>Number.isFinite(n)&&n>=0))
    const size = ['save','replay'].includes(kind) ? info.filesPerCycle : info.repeats
    const operations = size*durations.length
    const elapsedMs = durations.reduce((a,b)=>a+b,0)
    assert.ok(elapsedMs>0)
    out[kind] = {operations,elapsedMs,perSec:operations*1000/elapsedMs,
      meanMs:elapsedMs/operations,
      medianCycleMs:(durations[Math.floor((durations.length-1)/2)]+durations[Math.floor(durations.length/2)])/2,
      p95CycleMs:durations[Math.ceil(.95*durations.length)-1]}
  }
  return out
}

export function portReport(info,raw) {
  const modes = {native:'Direct port',session:'createSession',previous:'0.4 client',unbatched:'32 outstanding',fast:'connect',nativeBatch:'Direct grouped'}
  const names = {chrome:'Chrome',chromium:'Chrome for Testing',edge:'Edge',brave:'Brave',firefox:'Firefox'}
  const all=info.runs.flatMap(r=>Object.values(r.modes))
  const n=all.reduce((sum,r)=>sum+r.checked,0)
  const files=info.runs.reduce((sum,r)=>sum+r.files,0)
  const output=[
    '# BloodBridge '+info.version+' · persistent native messaging',
    '',
    n.toLocaleString('en-US')+' verified operation replies and '+files.toLocaleString('en-US')+' verified files and receipts in '+info.runs.length+' headless profiles, including warmups.',
    '',
    'All paths call the same starter executable. Each has its own warm native connection. This excludes browser startup, opening the host and negotiation. Each run rotates client order and uses the same workload.',
    '',
    '| Browser | Client | Serial ping (ms) | 4 pings at once (calls/s) | 32 pings at once (calls/s) | Save group (ms) | Replay group (ms) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |'
  ]
  for (const name of info.names) for (const [mode,label] of Object.entries(modes)) {
    const stats=info.summary[name][mode]
    if (!stats) continue
    const n=info.filesPerCycle
    output.push('| '+[names[name],label,stats.serial.meanMs.toFixed(3),Math.round(stats.four.perSec),Math.round(stats.burst.perSec),
      (n*stats.save.meanMs).toFixed(2),(n*stats.replay.meanMs).toFixed(2)].join(' | ')+' |')
  }
  output.push('','## Method','',
    '- Direct port uses runtime.connectNative and posts each request separately. Direct grouped sends an array to the same batch-aware host in one message. Both controls have one listener and one promise per group. They omit client safeguards.',
    '- createSession uses the default queue. The 32 outstanding control disables grouping. connect uses automatic grouping. The optional 0.4 control uses the archived client with its defaults on the new host.',
    '- The timer covers extension calls until all replies arrive. Payload and ID generation and the independent reply checks are outside it. Throughput divides operations by total elapsed time. Serial latency is total sequential time per call. Save and replay columns are means per group. The JSON median and p95 are cycle durations, not individual calls.',
    '- Each browser has '+info.rounds+' fresh profile(s), each with '+info.cycles+' timed cycles after warmup. In each cycle each path performs '+info.repeats+' pings at each width, then saves '+info.filesPerCycle+' distinct 128-byte titles in one group and replays those keys in another group. Files, receipt records and bytes are checked on disk.',
    '- '+info.names.map(n=>names[n]+' '+info.runs.find(r=>r.name===n).product).join(', ')+'.',
    '- '+info.hostOS+', '+info.cpu+', '+info.memoryGiB+' GiB RAM, Node '+info.node+', Playwright '+info.playwright+', '+info.blood+'.',
    '- '+info.started+' to '+info.finished+'.',
    '- SDK SHA-256 `'+info.sdkSHA256+'`.',
    ...(info.previous?['- Prior SDK SHA-256 `'+info.previous.sdkSHA256+'`. After timing, connect also completed '+info.runs.reduce((n,r)=>n+r.fallbackChecked,0)+' separate fallback pings on the actual 0.4 host.']:[]),
    '','Run `npm run benchmark:ports -- '+(info.rounds===1?info.cycles===2?'--smoke ':'--quick ':'')+(info.previous?'--baseline ':'')+'--browser '+info.names.join(',')+'`. [Raw durations]('+raw+').','')
  return output.join('\n')
}
