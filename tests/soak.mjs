// Direct stdio longevity probe. All messages are read-only. No registration or browser.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { encodeFrame, decodeFrame } from '../packages/client/index.js'
import { exe, hosts, root } from './fixture.mjs'
import path from 'node:path'

const version = JSON.parse(readFileSync(path.join(root,'package.json'))).version
const p = spawn(exe(hosts.notes),['chrome-extension://'+hosts.chromium+'/'],{windowsHide:true,timeout:120000})
const closed = once(p,'close')
const out = p.stdout[Symbol.asyncIterator]()
let id = 0
let buf = Buffer.alloc(0)
const stats = { version, start:new Date().toISOString(), samples:[] }
function sample(tag) {
  const bytes = Number(execFileSync('powershell.exe',['-NonInteractive','-NoProfile','-Command',
    '(Get-Process -Id '+p.pid+' -ErrorAction Stop).PrivateMemorySize64'],{windowsHide:true,encoding:'utf8',timeout:5000}))
  assert.ok(Number.isFinite(bytes) && bytes > 0)
  stats.samples.push({tag,privateBytes:bytes,checked:id})
  console.log(tag,id,'replies, private bytes',bytes)
}
async function readFrame() {
  while(buf.length<4 || buf.length<buf.readUInt32LE()+4) {
    const chunk=await out.next()
    assert.ok(!chunk.done)
    buf=Buffer.concat([buf,chunk.value])
  }
  const end=buf.readUInt32LE()+4
  const frame=decodeFrame(buf.subarray(0,end))
  buf=buf.subarray(end)
  return frame
}
async function batch(count,op,payload,grouped=false) {
  const messages=Array.from({length:count},(_,i)=>{
    const key='q'+(++id)
    return {v:1,op:grouped && i%7===0 ? 'missing' : op,payload,id:key,idempotency_key:key}
  })
  p.stdin.write(grouped ? encodeFrame(messages) : Buffer.concat(messages.map(q=>encodeFrame(q))))
  const replies=grouped ? await readFrame() : null
  if (grouped) assert.ok(Array.isArray(replies) && replies.length===count)
  for(const [i,q] of messages.entries()) {
    const r=grouped ? replies[i] : await readFrame()
    assert.equal(r.id,q.id)
    assert.equal(r.receipt.key,q.id)
    assert.equal(r.ok,q.op!=='missing')
    if (q.op==='missing') assert.equal(r.error.code,'unknown_op')
    else assert.equal(r.data.host,hosts.notes)
    if (q.op==='bridge.session') assert.equal(r.data.batch,32)
  }
}
try {
  await batch(1,'bridge.session',{})
  for(let i=0;i<16;i++) await batch(64,'ping',{})
  sample('warm')
  for(let i=0;i<4;i++) {
    for(let j=0;j<256;j++) await batch(64,'ping',{})
    sample('small-'+i)
  }
  for(let i=0;i<4;i++) {
    for(let j=0;j<512;j++) await batch(32,'ping',{},true)
    sample('grouped-'+i)
  }
  const x='x'.repeat(256*1024)
  for(let i=0;i<4;i++) {
    for(let j=0;j<8;j++) await batch(4,'missing',{x})
    sample('large-'+i)
  }
  await batch(1,'ping',{})
  assert.equal(buf.length,0)
} finally {
  p.stdin.end()
  assert.deepEqual(await closed,[0,null])
}
stats.checked=id
stats.end=new Date().toISOString()
console.log('PASS',stats.checked,'correlated replies in one host, clean EOF')
const result = path.join(root,'dist','soak-'+version+'-'+stats.start.replaceAll(/[:.]/g,'-')+'.json')
writeFileSync(result, JSON.stringify(stats,null,2)+'\n', {flag:'wx'})
console.log('Saved',result)
