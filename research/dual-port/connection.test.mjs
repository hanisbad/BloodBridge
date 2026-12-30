import assert from 'node:assert/strict'
import {after, test} from 'node:test'
import {copyFileSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {labModules} from './harness.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'bridge-channel-'))
after(() => rmSync(dir, {recursive:true, force:true}))
for (const file of [...labModules(dir), path.join(import.meta.dirname, 'connection.mjs')]) {
  const target = path.join(dir, path.basename(file))
  if (file !== target) copyFileSync(file, target)
}
const {connect} = await import(pathToFileURL(path.join(dir, 'connection.mjs')))
const host = 'org.example.lab'
const proof = 'b'.repeat(64)

function fixture(t, lab = 'bytes', maxInFlight = 32) {
  const sockets = [], ports = []
  function event() {
    const listeners = new Set()
    return {
      addListener: fn => listeners.add(fn),
      removeListener: fn => listeners.delete(fn),
      emit: data => listeners.forEach(fn => fn(data))
    }
  }
  const runtime = { connectNative() {
    const port = {
      onMessage:event(), onDisconnect:event(), sent:[],
      postMessage(frame) { this.sent.push(frame) },
      disconnect() { this.closed = true },
      hello() {
        const [{id}] = this.sent
        this.onMessage.emit({v:1, id, ok:true, replayed:false, receipt:{key:id},
          data:{host, session:1, port:1234, tickets:'a'.repeat(64) + proof}})
      }
    }
    ports.push(port)
    return port
  }}
  class Socket {
    static OPEN = 1
    readyState = 1
    sent = []
    constructor() { sockets.push(this) }
    send(data) { this.sent.push(data) }
    close() { this.closed = true }
  }
  const original = globalThis.WebSocket
  const chrome = globalThis.chrome
  globalThis.WebSocket = Socket
  globalThis.chrome = {runtime}
  const client = connect(host, {lab, readOnly:['lab.echo'], fast:true, maxInFlight})
  t.after(async () => {
    await client.close()
    if (chrome === undefined) delete globalThis.chrome
    else globalThis.chrome = chrome
    globalThis.WebSocket = original
  })
  return {client, ports, sockets}
}

test('proof gates application data and bad proof closes both transports', async t => {
  const {client, ports, sockets} = fixture(t)
  const call = client.call('lab.echo', {text:'never posted'})
  ports[0].hello()
  sockets[0].onopen()
  assert.equal(client.connected, false)
  assert.deepEqual(sockets[0].sent, ['a'.repeat(64)])
  sockets[0].onmessage({data:'wrong'})
  await assert.rejects(call, {code:'TRANSPORT', ambiguous:false})
  assert.ok(ports[0].closed && sockets[0].closed)
})

test('a failed upgrade negotiates once more with a fresh port before any call is sent', async t => {
  const {client, ports, sockets} = fixture(t)
  const pending = client.call('lab.echo', {text:'one'}, {id:'first'})
  ports[0].hello()
  const stale = sockets[0].onerror
  stale()
  assert.equal(ports.length, 2)
  assert.ok(ports[0].closed && sockets[0].closed)
  assert.notEqual(ports[1].sent[0].id, ports[0].sent[0].id)
  assert.equal(sockets[0].sent.length, 0)
  ports[1].hello()
  stale()
  sockets[1].onopen()
  sockets[1].onmessage({data:proof})
  assert.equal(sockets[1].sent.length, 2)
  sockets[1].onmessage({data:new TextEncoder().encode('\0first first one').buffer})
  assert.equal((await pending).data.text, 'one')
})

test('a second failed upgrade stops and identifies the failed phase', async t => {
  const {client, ports, sockets} = fixture(t)
  const pending = client.ready()
  for (let i = 0; i < 2; i++) {
    ports[i].hello()
    sockets[i].onerror()
  }
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'TRANSPORT')
    assert.match(error.cause.message, /upgrade/)
    return true
  })
  assert.equal(ports.length, 2)
  assert.ok(sockets.every(socket => socket.closed))
})

test('a lost proof never resends credentials or application data', async t => {
  const {client, ports, sockets} = fixture(t)
  const pending = client.call('lab.echo', {text:'not posted'})
  ports[0].hello()
  sockets[0].onopen()
  sockets[0].onerror()
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'TRANSPORT')
    assert.equal(error.ambiguous, false)
    assert.match(error.cause.message, /proof/)
    return true
  })
  assert.equal(ports.length, 1)
  assert.equal(sockets[0].sent.length, 1)
})

for (const limit of [3, 32]) {
  test('large binary calls respect the smaller of the window and maxInFlight ' + limit, async t => {
    const {client, ports, sockets} = fixture(t, 'bytes', limit)
    const ready = client.ready()
    ports[0].hello()
    sockets[0].onmessage({data:proof})
    await ready
    const text = 'QUJD'.repeat(16384)
    const calls = Array.from({length:16}, (_, i) => client.call('lab.echo', {text}, {id:'id'+i}))
    const socket = sockets[0]
    for (let i = 0; i < calls.length; i++) {
      assert.equal(socket.sent.length, Math.min(calls.length, i + Math.min(8, limit)))
      const data = new TextEncoder().encode('\0id' + i + ' id' + i + ' ' + text)
      socket.onmessage({data:data.buffer})
    }
    for (const reply of await Promise.all(calls)) assert.equal(reply.data.text, text)
  })
}

test('duplicate native hello cannot open another socket', async t => {
  const {client, ports, sockets} = fixture(t)
  const ready = client.ready()
  ports[0].hello()
  ports[0].hello()
  await assert.rejects(ready, {code:'TRANSPORT'})
  assert.equal(sockets.length, 1)
  assert.ok(sockets[0].closed)
})

test('the read-only lab refuses to open a connection for writes', () => {
  assert.throws(() => connect(host, {lab:'bytes', readOnly:['clip.save']}), /read-only/)
  assert.throws(() => connect(host, {lab:'constructor', readOnly:['lab.echo']}), /Unknown transport/)
})

for (const lab of ['plain', 'bytes']) {
  test(lab + ' closes after a posted deadline without replay', async t => {
    const {client, ports, sockets} = fixture(t, lab)
    const ready = client.ready()
    ports[0].hello()
    if (lab === 'bytes') sockets[0].onmessage({data:proof})
    await ready
    const pending = client.call('lab.echo', {text:'lost'}, {timeoutMs:50})
    await assert.rejects(pending, {code:'TIMEOUT', ambiguous:true})
    assert.equal(ports.length, 1)
    assert.ok(ports[0].closed)
    if (lab === 'bytes') {
      assert.equal(sockets[0].sent.length, 1)
      assert.ok(sockets[0].closed)
    } else assert.equal(ports[0].sent.length, 2)
  })

  test(lab + ' disconnect never replays posted requests or reuses a stale reply', async t => {
    const {client, ports, sockets} = fixture(t, lab)
    const request = () => client.call('lab.echo', {text:'original'}, {id:'call'})
    const first = request()
    ports[0].hello()
    if (lab === 'bytes') sockets[0].onmessage({data:proof})
    assert.equal(client.connected, true)
    const late = sockets[0]?.onmessage
    if (late) sockets[0].onclose()
    else ports[0].onDisconnect.emit()
    await assert.rejects(first, {code:'TRANSPORT', ambiguous:true})
    assert.equal(ports.length, 1)
    const next = request()
    ports[1].hello()
    if (late) {
      sockets[1].onmessage({data:proof})
      const frame = text => ({data:new TextEncoder().encode('\0call call ' + text).buffer})
      late(frame('stale'))
      assert.equal(sockets[1].sent.length, 1)
      sockets[1].onmessage(frame('original'))
    } else {
      assert.equal(ports[1].sent.length, 2)
      const reply = text => ({v:1, id:'call', ok:true, replayed:false, receipt:{key:'call'}, data:{text}})
      ports[0].onMessage.emit(reply('stale'))
      ports[1].onMessage.emit(reply('original'))
    }
    assert.equal((await next).data.text, 'original')
  })
}
