import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'

export const labels = { chrome:'Chrome', edge:'Edge', brave:'Brave', firefox:'Firefox', chromium:'Chrome for Testing' }
const modes = {
  echo:['native','packed','old32','old64','sdk32','sdk64'],
  bulk:['old','single','pair','four'],
  first:['oldCold','oldReady','sdkCold','sdkReady']
}

const transportModes = ['native','packed','old32','old64','ref32','ref64','sdk32','sdk64']

function stats(values, count) {
  const times = values.toSorted((a,b) => a-b)
  const n = times.length
  assert.ok(n && times.every(x => Number.isFinite(x) && x >= 0))
  const median = (times[Math.floor((n-1)/2)] + times[Math.floor(n/2)]) / 2
  const ms = times.reduce((a,b) => a+b, 0)
  const p95 = times[Math.ceil(n*0.95)-1]
  return count ? {n,median,p95,ms,calls:n*count,rate:ms ? 1000*n*count/ms : null} : {n,median,p95,ms}
}

export function summarize(runs, {cases, cycles, writeCycles, firstCycles, sizes, transport}) {
  function collect(kind, select, expected, count, field = 'ms') {
    return Object.fromEntries((transport ? transportModes : modes[kind]).map(mode => {
      const times = runs.flatMap(run => {
        const rows = run[kind].filter(row => row.mode === mode && select(row))
        assert.deepEqual(rows.map(r => r.cycle), Array.from({length:expected}, (_,i) => i+1))
        return rows.map(row => row[field])
      })
      return [mode, stats(times, count)]
    }))
  }
  const out = {}
  for (const test of cases)
    out[test.id] = collect('echo', row => row.test === test.id, cycles, 64*test.reps)
  if (transport) return out
  for (const size of sizes)
    out['write'+size] = collect('bulk', row => row.size === size, writeCycles)
  out.click = collect('first', () => true, firstCycles)
  out.total = collect('first', () => true, firstCycles, undefined, 'totalMs')
  return out
}

function chartData(info) {
  const { version, started, hostOS, names, rounds, summary } = info
  const products = Object.fromEntries(info.runs.map(run => [run.name,run.product]))
  return { version, previous:info.previous.version, reference:info.reference?.version,
    started, hostOS, names, rounds, summary, labels, products }
}

export function saveChart(info, file, earlier = []) {
  const data = chartData(info)
  if (earlier.length) data.earlier = earlier.map(chartData)
  const template = readFileSync(new URL('./compare-chart.html',import.meta.url),'utf8')
  const html = template.replace('DATA_HERE', () => JSON.stringify(data).replaceAll('<','\\u003c'))
  writeFileSync(file, html, {flag:'wx'})
  console.log('Saved', file)
}

export function report(info, raw) {
  if (info.transport) return transportReport(info, raw)
  const {names, runs, rounds, summary, version, previous} = info
  const old = previous.version
  const rate = x => x.rate === null ? 'n/a' : x.rate.toFixed(1)
  const pair = x => x.median.toFixed(2) + ' / ' + x.p95.toFixed(2)
  const total = prop => runs.reduce((a,r) => a + r[prop], 0).toLocaleString('en-US')
  const row = items => '| ' + items.join(' | ') + ' |'
  const lines = [
    '# BloodBridge ' + version + ' versus ' + old + (rounds === 1 ? ' · short check' : ''), '',
    '[Explore the measurements](' + raw.replace('.json','.html') + ')', '',
    'Each browser ran both packages in ' + rounds + ' fresh, headless ' + (rounds === 1 ? 'profile' : 'profiles') + ' on one Windows PC. ' +
      'We checked ' + total('checked') + ' pings and echoes and ' + total('files') + ' new files with their receipts, including warmups. ' +
      'The [raw data](' + raw + ') includes every timed cycle in execution order.', ''
  ]
  function table(title, key, kind, titles, format) {
    lines.push('### '+title, '', row(['Browser',...titles]), row(['---', ...titles.map(()=>'---:')]))
    for (const name of names) lines.push(row([labels[name],...modes[kind].map(mode => format(summary[name][key][mode]))]))
    lines.push('')
  }
  lines.push('## Warm ports in calls per second', '',
    'Higher is faster. Each size ran for '+rounds*info.cycles+' timed cycles per browser and mode, with 64 independent calls per wave. '+
    'Rates divide all calls by total time. The native control sends each request separately, while packed native sends prebuilt groups of up to 32 or 256 KiB. '+
    'Both controls skip SDK checks and use one promise per wave. Each SDK handles individual promises, validation, deadlines and correlation. '+
    'The 64-call profile uses maxInFlight on '+old+' and the readOnly allowlist on '+version+'. '+
    'On compatible hosts the current client can send compact packets. Chromium also pairs ordinary large messages and allows up to eight large calls in flight.', '')
  const controls = ['Native','Packed native',old+' · 32',old+' · 64',version+' · 32',version+' · 64']
  const largeCases = [['large','64 KiB echo'],['nested','64 KiB echo plus nested metadata'],
    ['mixed','64 KiB echo with dense Unicode and escapes']]
  for (const [key,title] of [...largeCases, ['medium','4 KiB echo'], ['small','128 B echo'], ['ping','Ping']])
    table(title,key,'echo',controls,rate)

  lines.push('## Time per wave of 64 large calls in milliseconds', '',
    'Each cell shows the median and nearest-rank p95 for a whole wave. Lower is faster.', '')
  for (const [key,title] of largeCases) table(title,key,'echo',controls,pair)
  lines.push('## Time to save files in milliseconds', '',
    'Lower is faster. Each cell shows the median and nearest-rank p95. '+
    'For each size, '+rounds*info.writeCycles+' timed sets per browser and mode each saved 64 independent titles in two waves. '+
    'All writers use the same atomic file and receipt paths. Four writers run four host processes with a combined limit of 32 outstanding calls per wave. '+
    'Each process was ready before timing. A single port preserves dispatch order.', '')
  for (const size of info.sizes) table('64 files of '+size+' bytes','write'+size,'bulk',
    [old+' · 1 writer',version+' · 1 writer','2 writers','4 writers'],pair)
  lines.push('A first save used a fresh host for each 128-byte title, '+rounds*info.firstCycles+' samples per browser and mode. '+
    'Click time excludes any earlier negotiation. Total time includes it. This measures the SDK and host, excluding the optional browser journal.', '')
  for (const [key,title] of [['click','First save from simulated click'],['total','First save including startup']])
    table(title,key,'first',[old+' cold',old+' ready',version+' cold',version+' ready'],pair)
  lines.push('## Paired trials', '',
    'The ratios below use total throughput for echoes and median time saved for writes. '+
    'The count shows how often the new SDK finished its matched cycle faster, excluding ties.', '',
    row(['Browser','64 KiB · default vs '+old,'64 KiB · default vs native','128 B · four writers vs '+old,'8 KiB · four writers vs '+old]),
    row(['---','---:','---:','---:','---:']))
  for (const name of names) {
    const browserRuns = runs.filter(r => r.name === name)
    const stats = summary[name]
    function wins(kind, match, a, b) {
      const paired = mode => browserRuns.flatMap(run => run[kind].filter(r => match(r) && r.mode === mode))
      const old = paired(a), current = paired(b)
      const faster = current.filter((row,i) => row.ms < old[i].ms).length
      return ' ('+faster+'/'+current.length+')'
    }
    const large = mode => (stats.large.sdk32.rate/stats.large[mode].rate).toFixed(2)+'×'+
      wins('echo',r => r.test === 'large',mode,'sdk32')
    function saving(size) {
      const s = stats['write'+size]
      return (100*(1-s.four.median/s.old.median)).toFixed(1)+'%'+wins('bulk',r=>r.size === size,'old','four')
    }
    lines.push(row([labels[name],large('old32'),large('native'),saving(128),saving(8192)]))
  }
  lines.push('', '## Method and versions', '',
    'Both hosts were built from offline SDK archives with the same disposable lab.echo operation. '+
    'Each complete block of trials puts every mode in each position and after each other mode once. '+
    'The ordinary 64 KiB fixture uses Ω🩸 and ASCII padding. The nested case adds metadata to a distinct 64 KiB text field per request. '+
    'The mixed case uses distinct messages with quotes, line breaks, backslashes and multibyte text. '+
    'Request creation, response equality checks and disk verification ran outside the timings. SDK checks ran inside. '+
    'We verified IDs, keys, replay flags, the full echoed text, file bytes, exact output sets and receipt paths. We also checked the new receipt caller and operation.',
    '', '- '+info.hostOS+' · '+info.cpu+' · '+info.memoryGiB+' GiB RAM.',
    '- Node '+info.node+', Playwright '+info.playwright+', '+info.blood+'.',
    ...names.map(name => '- '+labels[name]+' '+runs.find(r => r.name === name).product+'.'),
    '- '+old+' SDK SHA-256 `'+previous.sdkSHA256+'`.',
    '- '+version+' SDK SHA-256 `'+info.sdkSHA256+'`.', '',
    'To repeat this run, put both SDK archives in `dist` and run `npm run benchmark:compare -- ' +
    (info.cycles === 1 ? '--smoke ' : rounds === 1 ? '--quick ' : '')+'--browser '+names.join(',')+'`.', '')
  return lines.join('\n')
}

function transportReport(info, raw) {
  const {names, runs, summary, version, previous, reference, rounds, cycles} = info
  const title = {
    ping:'Ping', small:'128 B', medium:'4 KiB', large:'64 KiB padded text', nested:'64 KiB and metadata',
    mixed:'64 KiB escaped Unicode', records:'64 KiB event log', random:'64 KiB pseudorandom Base64'
  }
  const count = runs.reduce((n,r) => n+r.checked,0)
  const row = cells => '| '+cells.join(' | ')+' |'
  const lines = [
    '# BloodBridge transport comparison'+(rounds === 1 ? ' · short check' : ''), '',
    '[Interactive results]('+raw.replace('.json','.html')+') · [Every timed cycle]('+raw+')', '',
    'All three Windows SDK archives ran in the same '+rounds+' fresh headless profile(s) per browser. '+
    'Each mode ran '+rounds*cycles+' timed cycles per workload. Including warmups, '+count.toLocaleString('en-US')+
    ' replies passed checks for IDs, keys, replay state, host or full text and metadata.', '',
    '## Throughput in calls per second', '',
    'Rates divide all timed calls by elapsed time. Each wave contains 64 independent requests. '+
    'The native port sends one frame per request. Native groups use prebuilt arrays of up to 32 requests or 256 KiB. '+
    'Both skip SDK checks and use one promise per wave. The SDKs validate each call and resolve individual promises. '+
    'The last column counts timed cycles in which the new default beat the direct port. Ties are excluded from wins.', '',
    row(['Browser and workload','Native','Grouped',...[previous.version,reference.version,version].flatMap(v => [v+' default',v+' 64']),'Wins']),
    row(['---',...transportModes.map(()=>'---:'),'---:'])
  ]
  for (const name of names) {
    const profiles = runs.filter(r => r.name === name)
    assert.equal(profiles.length,rounds)
    for (const {id} of info.cases) {
      const times = mode => profiles.flatMap(r => r.echo.filter(t => t.test === id && t.mode === mode).map(t => t.ms))
      const direct = times('native')
      const wins = times('sdk32').filter((ms,i) => ms < direct[i]).length
      lines.push(row([labels[name]+' · '+title[id], ...transportModes.map(m => summary[name][id][m].rate.toFixed(1)),
        wins+'/'+direct.length]))
    }
  }
  lines.push('', '## Method', '',
    'Each SDK used its matching host. Both native controls used the newest host. The same disposable echo handler '+
    'returned the parsed payload through Blood serialization. The generated inputs were shared by all modes in a cycle. '+
    'The padded, nested and escaped fixtures repeat text. The other two 64 KiB inputs use distinct synthetic event records and seeded pseudorandom bytes encoded as Base64. '+
    'Each full eight-cycle block balances mode positions and predecessors. Input creation, port startup and the harness checks ran outside the timer. '+
    'The raw results include median and p95 cycle times in milliseconds, workload repetitions, exact versions and archive and host hashes.', '',
    'The default allows 32 outstanding calls per wave. The 64 profile uses maxInFlight on 0.5 and a read-only allowlist on later SDKs. '+
    'Large Chromium requests on 0.6 and 0.7 have a separate eight-call limit. This run measures warm throughput on one machine. It excludes file writes.', '',
    '- '+info.hostOS+' · '+info.cpu+' · '+info.memoryGiB+' GiB RAM.',
    '- Node '+info.node+', Playwright '+info.playwright+', '+info.blood+'.',
    ...names.map(name => '- '+labels[name]+' '+runs.find(r => r.name === name).product+'.'), '',
    'Put all three SDK ZIPs in `dist` and run `npm run benchmark:compare -- --transport '+
    (cycles === 1 ? '--smoke ' : rounds === 1 ? '--quick ' : '')+'--browser '+names.join(',')+'`.', '')
  return lines.join('\n')
}
