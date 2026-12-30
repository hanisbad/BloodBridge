// Render the machine-readable benchmark without including any temporary paths or IDs.
const labels = {chrome:'Chrome',chromium:'Chrome for Testing',edge:'Edge',brave:'Brave',firefox:'Firefox'}
const ms = n => n.toFixed(2)
const rate = n => n === null ? 'below timer resolution' : n.toFixed(1)
const pair = stat => ms(stat.median) + ' / ' + ms(stat.p95)
const ratio = (a,b) => b ? (a/b).toFixed(2)+'×' : 'below timer resolution'
const row = values => '| '+values.join(' | ')+' |'

export function report(info, rawName) {
  const old = info.previous
  const modes = [...(old?['previous']:[]),'oneShot','session','fast']
  const version = {previous:old?.version+' one-shot', oneShot:info.version+' one-shot', session:info.version+' createSession', fast:info.version+' connect'}
  const runs = info.runs.flatMap(r => Object.values(r.modes))
  const count = key => runs.reduce((sum,r) => sum+r[key],0).toLocaleString('en-US')
  const short = info.rounds === 1
  const text = [
    '# BloodBridge '+info.version+' · '+(short ? 'short validation run' : 'browser benchmark'),
    '',
    'Verified '+count('checked')+' application replies and '+count('files')+' saved titles and receipts in '+
      info.runs.length+' fresh headless profiles. Counts include warmups and the raw browser control. '+
      'Protocol negotiation and compatibility checks are separate.',
    ''
  ]
  if (short) text.push('This short run checks the harness. Use the full run for performance comparisons.','')
  text.push('## Saving 128 UTF-8 bytes','',
    'Cells give the median in milliseconds for '+(info.rounds*info.cycles)+' measured saves per browser and mode. '+
    'Speedup divides one-shot latency by connect latency. Both session clients have already opened their ports.','',
    row(['Browser',...(old?[old.version]:[]),info.version+' one-shot','createSession','connect','vs. same release',...(old?['vs. '+old.version]:[])]),
    row(['---',...Array(old?6:4).fill('---:')]))
  for (const name of info.names) {
    const s = info.summary[name]
    const value = mode => s[mode].save128.median
    text.push(row([labels[name],...modes.map(m=>ms(value(m))),ratio(value('oneShot'),value('fast')),
      ...(old?[ratio(value('previous'),value('fast'))]:[])]))
  }
  text.push('','## Latency distribution','',
    'Each cell gives median / nearest-rank p95 in milliseconds. Each mode used unique save keys. Replay reused that mode’s own original key and payload.',
    '','| Browser | Mode | Ping | Save 128 B | Save 8 KiB | Replay |','| --- | --- | ---: | ---: | ---: | ---: |')
  for (const name of info.names) for (const mode of modes) {
    const s = info.summary[name][mode]
    text.push(row([labels[name],version[mode],...[s.ping,s.save128,s.save8192,s.replay].map(pair)]))
  }
  text.push('','## First ping and sustained ping throughput','',
    'First-ping numbers are individual observations, one per profile, after extension startup. They include opening a native process and any session handshake. '+
    'Throughput uses '+(info.batches*4*info.rounds)+' additional pings per mode and width. Each batch waits for all replies. Hosts process session messages serially.',
    '','| Browser | Mode | First pings (ms) | Serial calls/s | Four at once (calls/s) |','| --- | --- | ---: | ---: | ---: |')
  for (const name of info.names) for (const mode of modes) {
    const s = info.summary[name][mode]
    const first = info.runs.filter(r=>r.name===name).flatMap(r=>r.modes[mode].samples.first)
    text.push(row([labels[name],version[mode],first.map(ms).join(', '),rate(s.callsPerSec1),rate(s.callsPerSec4)]))
  }
  text.push('','## Conditions','',
    '- The browser profile order and the first mode in each cycle rotate. Each profile gets one warmup cycle before measurement. OS caches remain in place.',
    '- Timers run in the extension. A coarse timer may round an individual fast ping to zero. The report uses aggregate wall time for throughput.',
    '- The native host writes to disk. Every output path, receipt and saved byte is checked. Browser startup, input generation, verification on disk and report collection are outside the timers.',
    '- First pings have only '+info.rounds+' observation(s) per browser and mode. These measurements describe a single machine and the shipped example handler.',
    '- Direct sendNativeMessage ping control in ms (median / p95) — '+info.names.map(n=>labels[n]+' '+pair(info.summary[n].oneShot.raw)).join(', ')+'.',
    '- '+info.names.map(n=>labels[n]+' '+info.runs.find(r=>r.name===n).product).join(', ')+'.',
    '- '+info.hostOS+', '+info.cpu+', '+info.memoryGiB+' GiB RAM, Node '+info.node+', Playwright '+info.playwright+', '+info.blood+'.',
    '- '+info.started+' to '+info.finished+'.',
    '- SDK '+info.version+' SHA-256 `'+info.sdkSHA256+'`.')
  if (old) text.push('- SDK '+old.version+' SHA-256 `'+old.sdkSHA256+'`.',
    '- Both one-shot client and host version pairings succeeded after timing. The connect request against the older host failed before the user write. The file set was checked for extras.')
  const flags = [short ? info.cycles === 2 ? '--smoke' : '--quick' : '', old ? '--baseline' : '', '--browser '+info.names.join(',')].filter(Boolean)
  text.push('','Run `npm run benchmark -- '+flags.join(' ')+'` from the built workspace. [Raw timings and run metadata]('+rawName+').','')
  return text.join('\n')
}
