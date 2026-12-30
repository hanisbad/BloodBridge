// Run with the JSON report from npm run benchmark -- --browser chrome.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const source = process.argv[2]
const { version, summary, runs } = JSON.parse(readFileSync(source, 'utf8'))
const { oneShot, session, fast } = summary.chrome
const chrome = runs.find(run => run.name === 'chrome').product.split('.')[0]
const colors = ['#ded4db', '#ff5366']

function chart(name, title, direction, series, rows, format) {
  const max = Math.max(...rows.flatMap(([, a, b]) => [a, b]))
  const height = 120 + rows.length * 65
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="${height}" viewBox="0 0 800 ${height}" role="img">`,
    `<title>${title} · BloodBridge ${version} · Chrome ${chrome}</title>`,
    `<rect width="800" height="${height}" rx="14" fill="#170f19"/>`,
    '<g font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="19" fill="#fff6ef">',
    `<text x="26" y="39" font-size="25" font-weight="700">${title}</text>`,
    `<text x="774" y="38" text-anchor="end" fill="#e5bdc4">${direction}</text>`
  ]
  series.forEach((label, i) => {
    const x = 27 + i * 212
    svg.push(`<rect x="${x}" y="62" width="16" height="16" rx="3" fill="${colors[i]}"/>`,
      `<text x="${x + 25}" y="77">${label}</text>`)
  })
  svg.push(`<text x="774" y="77" text-anchor="end" fill="#cfbdcb">Chrome ${chrome} · v${version}</text>`)
  rows.forEach(([label, ...values], row) => {
    const y = 97 + row * 65
    svg.push(`<path d="M26 ${y}h748" stroke="#49313f"/>`,
      `<text x="26" y="${y + 39}" font-weight="600">${label}</text>`)
    values.forEach((value, i) => {
      const top = y + 13 + i * 25
      const width = (value / max * 482).toFixed(2)
      svg.push(`<rect x="180" y="${top}" width="482" height="14" fill="#35232f"/>`,
        `<rect x="180" y="${top}" width="${width}" height="14" fill="${colors[i]}"/>`,
        `<text x="774" y="${top + 14}" text-anchor="end" fill="${colors[i]}" font-weight="600">${format(value)}</text>`)
    })
  })
  svg.push('</g>', '</svg>', '')
  writeFileSync(join(dirname(source), `${version}-chrome-${name}.svg`), svg.join('\n'))
}

chart('latency', 'Median response time', 'Lower is faster',
  ['New host per call', 'Warm connect()'], [
    ['Ping', oneShot.ping.median, fast.ping.median],
    ['Save 128 B', oneShot.save128.median, fast.save128.median],
    ['Save 8 KiB', oneShot.save8192.median, fast.save8192.median]
  ], ms => ms.toFixed(1) + ' ms')

chart('throughput', 'Pings per second', 'Higher is faster',
  ['createSession()', 'connect()'], [
    ['One at a time', session.callsPerSec1, fast.callsPerSec1],
    ['Four at once', session.callsPerSec4, fast.callsPerSec4]
  ], rate => rate.toLocaleString('en-US', { maximumFractionDigits: 0 }))
