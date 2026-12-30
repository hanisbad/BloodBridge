// Optional slow test. Keep a real --get process receiving bytes past its two-minute deadline.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { encodeFrame, decodeFrame } from '../packages/client/index.js'
import { fixture, hosts, exe } from './fixture.mjs'

const f = await fixture()
let requests = 0
const server = createServer((req,res) => {
  requests++
  res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':4194304})
  const part = Buffer.alloc(8192)
  res.write(part)
  const timer = setInterval(()=>res.write(part),500)
  res.on('close',()=>clearInterval(timer))
})
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const request = {v:1,id:'slow',op:'download.start',idempotency_key:'slow',
    payload:{url:'http://127.0.0.1:'+server.address().port+'/slow'}}
  const started = performance.now()
  const p = spawn(exe(hosts.demo),['chrome-extension://'+hosts.chromium+'/'],
    {env:f.env, windowsHide:true, timeout:135000})
  const chunks = []
  const closed = once(p,'close')
  p.stdout.on('data',c=>chunks.push(c))
  p.stdin.end(encodeFrame(request))
  assert.deepEqual(await closed,[0,null])
  const elapsed = performance.now()-started
  const result = decodeFrame(Buffer.concat(chunks))
  assert.equal(result.error.code,'download_timeout',JSON.stringify(result))
  assert.ok(elapsed>=120000)
  assert.equal(requests,1)
  console.log('PASS real BloodDM slow transfer timed out after',Math.round(elapsed),'ms')
} finally {
  server.close()
  server.closeAllConnections()
  f.close()
}
