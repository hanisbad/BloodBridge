import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, symlinkSync, mkdirSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createClient, encodeFrame, decodeFrame } from '../packages/client/index.js'
import { fixture, hosts, hash, exe } from './fixture.mjs'

const f = await fixture()
const chrome = ['chrome-extension://'+hosts.chromium+'/', '--parent-window=0']
function request(op, payload = {}) {
  return {op, payload, v:1, id:randomUUID(), idempotency_key:randomUUID()}
}

async function run(host, frame, args = chrome, env = f.env, split = false) {
  const p = spawn(exe(host), args, {windowsHide:true, env, timeout:20000})
  const closed = once(p, 'close')
  const stdout = [], stderr = []
  p.stdout.on('data', b => stdout.push(b))
  p.stderr.on('data', b => stderr.push(b))
  p.stdin.on('error', err => { if (!['EPIPE','EOF'].includes(err.code)) throw err })
  if (split) {
    p.stdin.write(frame.slice(0,2))
    await new Promise(resolve => setTimeout(resolve, 25))
    p.stdin.write(frame.slice(2,7))
    await new Promise(resolve => setTimeout(resolve, 15))
    p.stdin.write(frame.slice(7)) // Keep pipe open until the host exits.
  } else p.stdin.end(frame)
  const [code, signal] = await closed
  assert.equal(signal, null)
  assert.equal(Buffer.concat(stderr).toString(), '')
  return {code, stdout: Buffer.concat(stdout)}
}
async function send(host, msg, ...options) {
  const result = await run(host, encodeFrame(msg), ...options)
  assert.equal(result.code, 0, host+' '+msg.op)
  const response = decodeFrame(result.stdout)
  assert.equal(response.id, msg.id)
  assert.equal(response.receipt.key, msg.idempotency_key)
  return response
}
const notes = createClient(hosts.notes, {send})
const demo = createClient(hosts.demo, {send})

try {
  assert.equal(await notes.status('note.save','unknown'), 'unconfirmed')
  assert.equal(existsSync(path.join(f.dir,'notes')),false, 'A read-only lookup created data')
  const ping = request('ping')
  const pkt = encodeFrame(ping)
  for (const host of [hosts.notes, hosts.demo]) {
    const image = readFileSync(exe(host))
    assert.equal(image.readUInt16LE(image.readUInt32LE(60)+24+68),2,host+' must be windowless')
    assert.equal((await send(host, ping, ['C:\\test\\'+host+'.json',hosts.firefox])).data.host, host)
    assert.equal((await send(host, ping, chrome, f.env, true)).data.host, host)
    assert.equal((await run(host,Buffer.concat([pkt,pkt]))).stdout.length,(await run(host,pkt)).stdout.length)
    for (const args of [[], ['https://example.org/'], [chrome[0]+'evil'], ['C:\\'+host+'.json','other@example.org']]) {
      const r = await run(host, pkt, args)
      assert.equal(r.code, 2)
      assert.equal(r.stdout.length,0)
    }
  }
  for (const bad of [Buffer.alloc(0), Buffer.alloc(4), Buffer.from([1,0,64,0]), pkt.slice(0,-1),
    Buffer.from([1,0,0,0,255]), encodeFrame({...ping,v:2}), encodeFrame({...ping,idempotency_key:'..'}),
    encodeFrame({...ping,payload:[]}), encodeFrame({...ping,id:'bad\\file'})]) {
    const r = await run(hosts.demo,bad)
    assert.equal(r.code,2)
    assert.equal(r.stdout.length,0)
  }
  for (const [host, op] of [[hosts.demo,'ping'], [hosts.notes,'ping'], [hosts.notes,'note.list']]) {
    assert.equal((await send(host,request(op,{extra:'1'}))).error.code,'bad_payload')
  }
  assert.equal((await send(hosts.demo,request('shell.run'))).error.code,'unknown_op')
  console.log('PASS actual hosts, Chrome and Firefox argument fixtures, split writes, open stdin, malformed input and caller rejection')
  for (const host of [hosts.demo, hosts.notes]) {
    const hello = request('bridge.session')
    const burst = [hello, ...Array.from({length:16}, () => request('ping'))]
    const packet = Buffer.concat(burst.map(q => encodeFrame(q)))
    const {code,stdout} = await run(host, packet)
    assert.equal(code,0)
    let offset=0
    for (const q of burst) {
      const end=offset+4+stdout.readUInt32LE(offset)
      const reply=decodeFrame(stdout.subarray(offset,end))
      assert.equal(reply.id,q.id)
      assert.equal(reply.data.host,host)
      assert.equal(reply.receipt.key,q.idempotency_key)
      if (q===hello) {
        assert.equal(reply.data.session,1)
        assert.equal(reply.data.batch,32)
        assert.equal(reply.data.compact,1)
      }
      offset=end
    }
    assert.equal(offset,stdout.length)
    for (const invalid of [Buffer.from([1]), Buffer.alloc(4), Buffer.from([1,0,64,0]),
      encodeFrame(hello), encodeFrame({...ping,id:'../foo'}),pkt.slice(0,-1)]) {
      const r=await run(host, Buffer.concat([encodeFrame(hello),invalid]))
      assert.equal(r.code,2)
      assert.equal(decodeFrame(r.stdout).id,hello.id)
    }
    const together = Array.from({length:32},()=>request('ping'))
    together[13] = request('missing')
    const after = request('ping')
    const joined = await run(host,Buffer.concat([encodeFrame(hello),encodeFrame(together),encodeFrame(after)]))
    assert.equal(joined.code,0)
    const start = joined.stdout.readUInt32LE()+4
    const end = start + 4 + joined.stdout.readUInt32LE(start)
    const items = decodeFrame(joined.stdout.subarray(start,end))
    assert.deepEqual(items.map(item=>item.id),together.map(item=>item.id))
    assert.equal(items[13].error.code,'unknown_op')
    assert.equal(items.filter(x=>x.data.host===host).length,31)
    assert.equal(decodeFrame(joined.stdout.subarray(end)).id,after.id)
    assert.equal((await run(host,encodeFrame(together))).code,2)
    for (const malformed of [[],[ping,ping],[ping,hello],[ping,{...after,v:2}], [...together,ping],
      ['empty','ping','x','x'], ['empty','bridge.session','a','b'], ['empty','ping','a','bad!'],
      ['repeat','4194304','{','x','}'], ['repeat','2','[','{}',']'], ['repeat','0','','',''],
      [ping,{...after,payload:{s:'x'.repeat(262144)}}]]) {
      const rejected = await run(host,Buffer.concat([encodeFrame(hello),encodeFrame(malformed)]))
      assert.equal(rejected.code,2)
      assert.equal(decodeFrame(rejected.stdout).id,hello.id)
    }
    assert.equal((await send(host,request('bridge.session',{bad:true}))).error.code,'bad_payload')
    const refused=await run(host,packet,['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'])
    assert.equal(refused.code,2)
    assert.equal(refused.stdout.length,0)
  }
  console.log('PASS framed sessions, negotiated one-shot compatibility, invalid frames and caller checks')
  {
    const root = path.join(f.dir,'compact')
    const env = {...f.env, BLOODBRIDGE_DATA_DIR:root}
    const hello = request('bridge.session')
    const save = request('note.save',{text:'MARKER'})
    const [head,tail] = JSON.stringify(save).split('MARKER')
    const packet = ['repeat','16384',head,'🩸',tail]
    const joined = await run(hosts.notes,Buffer.concat([encodeFrame(hello),encodeFrame(packet)]),chrome,env)
    assert.equal(joined.code,0)
    const reply = decodeFrame(joined.stdout.subarray(joined.stdout.readUInt32LE()+4))
    assert.equal(reply.id,save.id)
    assert.equal(reply.ok,true)
    assert.equal(reply.replayed,false)
    assert.equal(reply.receipt.key,save.idempotency_key)
    const text = '🩸'.repeat(16384)
    const file = path.join(root,'notes','n-'+save.idempotency_key+'.txt')
    assert.deepEqual(readFileSync(file),Buffer.from(text))
    const replay = await send(hosts.notes,{...save,payload:{text}},chrome,env)
    assert.ok(replay.ok && replay.replayed)
    assert.equal(replay.data.id,save.idempotency_key)
    console.log('PASS compact 64 KiB Unicode save, on-disk bytes and replay over ordinary JSON')
  }
  for (const override of [undefined, '', f.dir+'\\portable\\\\sub']) {
    const env = {...f.env, LOCALAPPDATA:f.dir+'\\local\\', BLOODBRIDGE_DATA_DIR:override}
    const found = await send(hosts.notes,request('note.list'),chrome,env)
    assert.equal(found.ok,true,JSON.stringify({override,error:found.error}))
    assert.ok(existsSync(path.join(override || path.join(env.LOCALAPPDATA,'BloodBridge'),'notes','receipts')))
  }
  const text = 'Catatan 🩸 "tests"\nمرحبا'
  const key = randomUUID()
  const saved = await notes.call('note.save',{text},{idempotencyKey:key})
  assert.equal(saved.data.id,key)
  const query = {...request('bridge.status',{operation:'note.save'}),idempotency_key:key}
  assert.deepEqual((await send(hosts.notes,query)).data,{state:'recorded_success'})
  assert.deepEqual((await send(hosts.notes,query,['C:\\test\\'+hosts.notes+'.json',hosts.firefox])).data,
    {state:'unconfirmed'})
  assert.equal(await notes.status('note.delete',key),'unconfirmed')
  assert.equal(await demo.status('note.save',key),'unconfirmed')
  const originalFile = path.join(f.dir,'notes','receipts','k-'+key,'receipt.json')
  const original = JSON.parse(readFileSync(originalFile))
  assert.equal(original.caller,chrome[0])
  for (const invalid of [
    {...original, key:'unrelated'}, {...original,fingerprint:'?'.repeat(64)},
    {...original,result:{...original.result,replayed:true}},
    {...original,result:{...original.result,ok:false,error:{code:'pending',message:'Unknown'}}}
  ]) {
    writeFileSync(originalFile,JSON.stringify(invalid))
    assert.equal(await notes.status('note.save',key),'unconfirmed')
  }
  writeFileSync(originalFile,JSON.stringify({fingerprint:original.fingerprint,result:original.result}))
  assert.equal(await notes.status('note.save',key),'unconfirmed')
  assert.equal((await notes.call('note.save',{text},{idempotencyKey:key})).replayed,true)
  writeFileSync(originalFile,JSON.stringify(original))
  assert.equal(readFileSync(path.join(f.dir,'notes','n-'+key+'.txt'),'utf8'),text)
  assert.deepEqual((await notes.call('note.list',{})).data.ids,[key])
  const trailing = await send(hosts.notes,request('note.list'),chrome,{...f.env,BLOODBRIDGE_DATA_DIR:f.dir+path.sep})
  assert.deepEqual(trailing.data.ids,[key],'data root with a trailing separator')
  assert.equal((await notes.call('note.get',{id:key})).data.text,text)
  await assert.rejects(notes.call('note.save',{text:'different'},{idempotencyKey:key}), {code:'key_conflict'})
  await notes.call('note.delete',{id:key})
  assert.equal(await notes.status('note.save',key),'recorded_success')
  await assert.rejects(notes.call('note.delete',{id:key},{idempotencyKey:'failed'}),{code:'missing'})
  assert.equal(await notes.status('note.delete','failed'),'recorded_failure')
  console.log('PASS read-only status, caller, key and operation checks, malformed, historical and legacy receipts')
  assert.equal((await notes.call('note.save',{text},{idempotencyKey:key})).replayed,true)
  await assert.rejects(notes.call('note.get',{id:key}),{code:'missing'})
  assert.deepEqual((await notes.call('note.list',{})).data.ids,[])
  const oversized = path.join(f.dir,'notes','n-large.txt')
  writeFileSync(oversized,'\x01'.repeat(200000)) // JSON escapes inflate the reply past 1 MiB.
  await assert.rejects(notes.call('note.get',{id:'large'}),{code:'too_large'})
  const readable = path.join(f.dir,'notes','n-chunk.txt')
  const bigText = 'Ω'.repeat(300000)
  writeFileSync(readable,bigText)
  const largeGroup = [request('note.get',{id:'chunk'}),request('note.get',{id:'chunk'}),
    request('note.get',{id:'large'}),request('ping')]
  const grouped = await run(hosts.notes,Buffer.concat([encodeFrame(request('bridge.session')),encodeFrame(largeGroup)]))
  assert.equal(grouped.code,0)
  let cursor = 4+grouped.stdout.readUInt32LE()
  const output = []
  let frames = 0
  while (cursor < grouped.stdout.length) {
    const n = grouped.stdout.readUInt32LE(cursor)
    assert.ok(n>0 && n<=1024*1024)
    const frame=decodeFrame(grouped.stdout.subarray(cursor,cursor+4+n))
    output.push(...(Array.isArray(frame)?frame:[frame]))
    cursor += n+4
    frames++
  }
  assert.ok(frames>1)
  assert.deepEqual(output.map(r=>r.id),largeGroup.map(q=>q.id))
  assert.equal(output[0].data.text,bigText)
  assert.equal(output[1].data.text,bigText)
  assert.equal(output[2].error.code,'too_large')
  assert.equal(output[3].data.host,hosts.notes)
  unlinkSync(readable)
  unlinkSync(oversized)
  const writeFirst = {...request('note.save',{text:'Should not run'}),idempotency_key:'rejected_frame'}
  const groupInvalid = await run(hosts.notes,Buffer.concat([encodeFrame(request('bridge.session')),
    encodeFrame([writeFirst,{...request('ping'),id:'x/y'}])]))
  assert.equal(groupInvalid.code,2)
  assert.equal(existsSync(path.join(f.dir,'notes','n-rejected_frame.txt')),false)
  assert.equal(existsSync(path.join(f.dir,'notes','receipts','k-rejected_frame')),false)
  console.log('PASS pre-dispatch group checks, bounded split replies and single oversized member')
  console.log('PASS notes save, list, get, delete, conflicting key, replay after deletion and bounded replies')

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const capture = await demo.call('screenshot.save',{png:png.toString('base64')})
  assert.deepEqual(readFileSync(capture.data.path),png)
  assert.equal(capture.data.sha256,hash(png))
  await assert.rejects(demo.call('screenshot.save',{png:'aGVsbG8='}),{code:'bad_payload'})
  assert.equal((await send(hosts.demo,request('screenshot.save',{png:png.toString('base64'),path:'../test'}))).error.code,'bad_payload')
  console.log('PASS saved PNG bytes and SHA-256',capture.data.sha256)

  const dm = request('download.start',{url:f.url})
  if (f.dm) {
    const results = await Promise.all([send(hosts.demo,dm),send(hosts.demo,{...dm,id:randomUUID()})])
    assert.equal(results.filter(r=>r.ok && !r.replayed).length,1,JSON.stringify(results))
    assert.ok(results.every(r=>r.ok || r.error.code==='pending'))
    const receipt = await demo.call(dm.op,dm.payload,{idempotencyKey:dm.idempotency_key})
    assert.equal(receipt.replayed,true)
    assert.equal(f.calls.filter(c=>c==='/sample.bin').length,1)
    assert.equal(receipt.data.sha256,hash(f.data))
    assert.deepEqual(readFileSync(receipt.data.path),f.data)
    console.log('PASS real BloodDM --get, concurrent requests + replay, 1 HTTP request, bytes',f.data.length,'SHA-256',receipt.data.sha256)
  } else console.log('SKIP optional download integration. Set BLOODBRIDGE_DM to enable it.')
  for (const url of ['file:///C:/Windows/', 'https://a/"--get', 'http://a/\0z']) {
    const answer=await send(hosts.demo,request(dm.op,{url}))
    assert.equal(answer.error.code,'bad_payload')
  }
  assert.equal((await send(hosts.demo,request(dm.op,dm.payload),chrome,
    {...f.env,BLOODBRIDGE_DM:path.join(f.dir,'absent.exe')})).error.code,'dm_missing')

  assert.equal((await demo.call('ai.complete',{prompt:text})).data.text,'mock: '+text)
  await assert.rejects(demo.call('ai.complete',{prompt:'redirect'}),{code:'ai_unavailable'})
  assert.equal(f.calls.includes('/should-not-follow'),false)
  assert.equal((await send(hosts.demo,request('ai.complete',{prompt:'x',url:'https://example.com'}))).error.code,'bad_payload')
  console.log('PASS loopback Ollama protocol fixture (mock only), non-configurable endpoint, refused HTTP redirect')

  const dest = path.join(f.dir,'outside')
  const alias = path.join(f.dir,'alias')
  mkdirSync(dest)
  symlinkSync(dest,alias,'junction')
  try {
    const r = await send(hosts.notes,request('note.save',{text}),chrome,{...f.env,BLOODBRIDGE_DATA_DIR:alias})
    assert.equal(r.error.code,'storage_error','Directory junction was accepted')
    assert.equal(existsSync(path.join(dest,'notes')),false)
  } finally { unlinkSync(alias) }
  const receiptDir = path.join(f.dir,'notes','receipts','k-interrupted')
  mkdirSync(receiptDir)
  writeFileSync(path.join(receiptDir,'before-exit'),'crash fixture')
  await assert.rejects(notes.call('note.save',{text},{idempotencyKey:'interrupted'}),{code:'pending'})
  assert.equal(existsSync(path.join(f.dir,'notes','n-interrupted.txt')),false)
  const damaged = 'damaged'
  const savedNote = await notes.call('note.save',{text},{idempotencyKey:damaged})
  assert.equal(savedNote.data.id,damaged)
  const brokenReceipt = path.join(f.dir,'notes','receipts','k-'+damaged,'receipt.json')
  writeFileSync(brokenReceipt,'{"fingerprint":')
  await assert.rejects(notes.call('note.save',{text},{idempotencyKey:damaged}),
    {code:'pending',ambiguous:true,idempotencyKey:damaged})
  assert.equal(await notes.status('note.save',damaged),'unconfirmed')
  assert.equal(await notes.status('note.save','interrupted'),'unconfirmed')
  assert.equal(readFileSync(brokenReceipt,'utf8'),'{"fingerprint":')
  assert.deepEqual((await notes.call('note.list',{})).data.ids,[damaged])
  console.log('PASS junction rejection, interrupted claims and damaged receipts remain ambiguous')

  // All ports compete for the same keys. Concurrent losers may see a pending
  // claim or its completed receipt, but only the creator may run each write.
  const competing = Array.from({length:16},(_,i)=>({
    ...request('note.save',{text:'Shared note '+i}),idempotency_key:'shared_'+i
  }))
  async function compete() {
    const items = competing.map(q=>({...q,id:randomUUID()}))
    const {code,stdout} = await run(hosts.notes,Buffer.concat([
      encodeFrame(request('bridge.session')),encodeFrame(items)
    ]))
    assert.equal(code,0)
    const replies=decodeFrame(stdout.subarray(4+stdout.readUInt32LE()))
    assert.deepEqual(replies.map(r=>r.id),items.map(q=>q.id))
    for (const [i,r] of replies.entries()) {
      assert.equal(r.receipt.key,items[i].idempotency_key)
      if (r.ok) assert.equal(r.data.id,items[i].idempotency_key)
      else assert.equal(r.error.code,'pending')
    }
    return replies
  }
  const racers = await Promise.all(Array.from({length:4},compete))
  const recovered = await compete()
  for (const [i,q] of competing.entries()) {
    assert.equal(racers.filter(items=>items[i].ok && !items[i].replayed).length,1)
    assert.ok(recovered[i].ok && recovered[i].replayed)
    assert.equal(readFileSync(path.join(f.dir,'notes','n-'+q.idempotency_key+'.txt'),'utf8'),q.payload.text)
    const receipt=path.join(f.dir,'notes','receipts','k-'+q.idempotency_key,'receipt.json')
    assert.equal(JSON.parse(readFileSync(receipt)).result.data.id,q.idempotency_key)
  }
  console.log('PASS four native sessions racing for 16 shared keys, one original per key and complete replay')
} finally { f.close() }
