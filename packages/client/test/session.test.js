import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { createSession, connect, connectWriters, BridgeError } from "@bloodbridge/client"

const host = "org.example.clips"
function event() {
  const listeners = new Set()
  return {
    addListener: f => listeners.add(f),
    removeListener: f => listeners.delete(f),
    emit: (...args) => { for (const f of [...listeners]) f(...args) },
    listeners
  }
}

function fixture(t, { hello = true, firefox = false } = {}) {
  const ports = []
  const runtime = { connectNative(name) {
    assert.equal(name, host)
    const port = {
      onMessage: event(), onDisconnect: event(), messages: [], closed: false,
      postMessage(q) {
        if (this.closed) throw Error("Port closed")
        if (!this.handshake) {
          assert.equal(q.op, "bridge.session")
          assert.deepEqual(q.payload, {})
          this.handshake = q
          if (hello) queueMicrotask(() => this.ready())
        } else this.messages.push(q)
      },
      ready(data = { host, session: 1 }) { this.respond(this.handshake, data) },
      respond(q, data = { value: q.payload.value ?? "" }, overrides = {}) {
        this.onMessage.emit({ v: 1, id: q.id, ok: true, replayed: false,
          receipt: { key: q.idempotency_key }, data, ...overrides })
      },
      drop() {
        this.closed = true
        if (firefox) this.error = { message: "Firefox host exited" }
        else runtime.lastError = { message: "Chrome host exited" }
        this.onDisconnect.emit(this)
        delete runtime.lastError
      },
      disconnect() { this.closed = true }
    }
    ports.push(port)
    return port
  } }
  const api = firefox ? "browser" : "chrome"
  globalThis[api] = { runtime }
  t.after(() => { delete globalThis[api] })
  return ports
}

function start(t, options) {
  const session = createSession(host, options)
  t.after(() => session.close())
  return session
}

test("session connection is lazy, negotiates once, and matches out-of-order replies", async t => {
  const ports = fixture(t)
  const s = start(t)
  assert.equal(ports.length, 0)
  const items = [1, 2, 3, 4].map(value => s.call("echo", { value }))
  await wait(0)
  assert.equal(ports.length, 1)
  const port = ports[0]
  assert.equal(port.messages.length, 4)
  for (const q of [...port.messages].reverse()) port.respond(q)
  assert.deepEqual((await Promise.all(items)).map(r => r.data.value), [1, 2, 3, 4])
  await s.close()
  assert.equal(port.closed, true)
  assert.equal(port.onMessage.listeners.size, 0)
  assert.equal(port.onDisconnect.listeners.size, 0)
  await s.close()
  await assert.rejects(s.call("ping", {}), { code: "CLOSED", ambiguous: false })
})

test("compatibility handshake prevents user writes on a one-shot or wrong host", async t => {
  const ports = fixture(t, { hello: false })
  const s = start(t)
  for (const data of [{ host }, { host: "org.other", session: 1 }, { host, session: 2 }]) {
    const call = s.call("clip.save", {}, { id: "save" })
    await wait(0)
    const port = ports.at(-1)
    port.ready(data)
    await assert.rejects(call, { code: "UNSUPPORTED_SESSION", id: "save", ambiguous: false })
    assert.equal(port.messages.length, 0)
    assert.equal(port.closed, true)
  }
})

test("an unresponsive handshake expires without sending user payloads", async t => {
  const ports = fixture(t, { hello: false })
  const s = start(t, { timeoutMs: 20 })
  await assert.rejects(s.call("clip.save", {}), { code: "TIMEOUT", ambiguous: false })
  assert.equal(ports[0].closed, true)
  assert.deepEqual(ports[0].messages, [])
})

test("queue limits, duplicate IDs, order and snapshots include requests awaiting a handshake", async t => {
  const ports = fixture(t, { hello: false })
  const s = start(t, { maxInFlight: 1, maxPending: 2 })
  const first = s.call("echo", { value: 1 }, { id: "first" })
  const payload = { value: 2 }
  const second = s.call("echo", payload, { id: "second" })
  payload.value = 99
  await assert.rejects(s.call("echo", {}, { id: "second" }), { code: "DUPLICATE_ID", ambiguous: false })
  await assert.rejects(s.call("echo", {}), { code: "QUEUE_FULL", ambiguous: false })
  const p = ports[0]
  p.ready()
  await wait(0)
  assert.equal(p.messages.length, 1)
  p.respond(p.messages[0])
  assert.equal((await first).data.value, 1)
  assert.equal(p.messages.length, 2)
  p.respond(p.messages[1])
  assert.equal((await second).data.value, 2)
})

test("the byte budget counts UTF-8 wire bytes and is returned after settlement", async t => {
  const ports = fixture(t)
  const s = start(t, { maxPendingBytes: 380 })
  const payload = { value: "🪴".repeat(45) }
  const first = s.call("echo", payload, { id: "a" })
  await assert.rejects(s.call("echo", payload, { id: "b" }), { code: "QUEUE_FULL", ambiguous: false })
  const p = ports[0]
  p.respond(p.messages[0])
  await first
  const next = s.call("echo", payload, { id: "c" })
  await wait(0)
  p.respond(p.messages[1])
  await next
})

test("queue wait consumes the timeout without interrupting a posted request", async t => {
  const ports = fixture(t)
  const s = start(t, { maxInFlight: 1 })
  const first = s.call("echo", {})
  await assert.rejects(s.call("echo", {}, { timeoutMs: 20 }), { code: "TIMEOUT", ambiguous: false })
  assert.equal(ports[0].messages.length, 1)
  assert.equal(ports[0].closed, false)
  ports[0].respond(ports[0].messages[0])
  await first
})

test("posted timeout retires the port, frees the slot and isolates stale callbacks", async t => {
  const ports = fixture(t)
  const s = start(t)
  const first = s.call("echo", {}, { id: "reusable", idempotencyKey: "retry", timeoutMs: 30 })
  await wait(0)
  const p = ports[0]
  const staleReply = [...p.onMessage.listeners][0]
  const staleDrop = [...p.onDisconnect.listeners][0]
  await assert.rejects(first, { code: "TIMEOUT", ambiguous: true, idempotencyKey: "retry" })
  assert.equal(p.closed, true)
  const next = s.call("echo", { value: 3 }, { id: "reusable", idempotencyKey: "retry" })
  await wait(0)
  staleReply({ id: "reusable", data: { value: -1 } })
  staleDrop(p)
  assert.equal(ports.length, 2)
  ports[1].respond(ports[1].messages[0])
  assert.equal((await next).data.value, 3)
})

for (const firefox of [true, false]) {
  test("disconnect rejects outstanding work once and reconnects only for new calls " + (firefox ? "Firefox" : "Chrome"), async t => {
    const ports = fixture(t, { firefox })
    const s = start(t, { maxInFlight: 1 })
    const a = s.call("clip.save", {}, { id: "a" })
    const b = s.call("clip.save", {}, { id: "b" })
    await wait(0)
    const p = ports[0]
    p.drop()
    const errors = await Promise.all([a, b].map(promise => promise.catch(e => e)))
    for (const e of errors) {
      assert.ok(e instanceof BridgeError)
      assert.equal(e.code, "TRANSPORT")
      assert.equal(e.cause.message, (firefox ? "Firefox" : "Chrome") + " host exited")
    }
    assert.equal(errors[0].ambiguous, true)
    assert.equal(errors[1].ambiguous, false)
    assert.equal(ports.length, 1)
    assert.equal(p.messages.length, 1)
    const ping = s.call("ping", {})
    await wait(0)
    assert.equal(ports[1].messages.length, 1)
    ports[1].respond(ports[1].messages[0])
    await ping
  })
}

test("idle shutdown waits for work, and a new call opens a new session", async t => {
  const ports = fixture(t)
  const s = start(t, { idleMs: 20 })
  const ping = s.call("ping", {})
  await wait(45)
  assert.equal(ports[0].closed, false)
  ports[0].respond(ports[0].messages[0])
  await ping
  await wait(45)
  assert.equal(ports[0].closed, true)
  const second = s.call("ping", {})
  await wait(0)
  ports[1].respond(ports[1].messages[0])
  await second
})

test("close settles posted and queued work with accurate uncertainty", async t => {
  fixture(t)
  const s = start(t, { maxInFlight: 1 })
  const posted = s.call("ping", {})
  const queued = s.call("ping", {})
  await wait(0)
  await s.close()
  await assert.rejects(posted, { code: "CLOSED", ambiguous: true })
  await assert.rejects(queued, { code: "CLOSED", ambiguous: false })
})

test("malformed and unrelated responses retire the port and do not falsely acknowledge a save", async t => {
  const ports = fixture(t)
  const s = start(t)
  for (const invalid of [{ id: "bogus" }, { receipt: { key: "bogus" } }, { replayed: 0 }, { data: null }]) {
    const call = s.call("clip.save", {})
    await wait(0)
    const p = ports.at(-1)
    p.respond(p.messages[0], {}, invalid)
    await assert.rejects(call, { code: "INVALID_RESPONSE", ambiguous: true })
    assert.equal(p.closed, true)
  }
})

test("a valid host error leaves the port usable, including pending receipts", async t => {
  const ports = fixture(t)
  const s = start(t)
  for (const code of ["pending", "too_large", "key_conflict", "unknown_op"]) {
    const call = s.call("clip.save", {})
    await wait(0)
    const p = ports[0]
    p.respond(p.messages.at(-1), {}, { ok: false, error: { code, message: "test" } })
    await assert.rejects(call, { code, ambiguous: code === "pending" || code === "too_large" })
  }
  assert.equal(ports.length, 1)
})

test("user validation applies to operations, never the handshake or a closed queue", async t => {
  const ports = fixture(t)
  const gate = Promise.withResolvers()
  const s = start(t, { validatePayload: async (_, p) => p.value === 1 || gate.promise,
    validateData: async (_, p) => p.value === 1 })
  const a = s.call("echo", { value: 1 })
  await wait(0)
  const p = ports[0]
  p.respond(p.messages[0], { value: 3 })
  await assert.rejects(a, { code: "INVALID_RESPONSE", ambiguous: true })
  const b = s.call("echo", { value: 2 })
  await s.close()
  gate.resolve(true)
  await assert.rejects(b, { code: "CLOSED", ambiguous: false })
  await wait(0)
  assert.equal(ports.reduce((n, p) => n + p.messages.length, 0), 1)
})

test("session rejects invalid settings, requests and missing native API locally", async () => {
  for (const option of ["idleMs","maxPending","maxPendingBytes","maxInFlight","timeoutMs"])
    for (const bad of [0, -1, 1.2, Infinity, "10"]) assert.throws(() => createSession(host, { [option]: bad }))
  assert.throws(() => createSession("org..bad"), { code: "INVALID_HOST" })
  assert.throws(() => createSession(host, { send() {} }))
  const s = createSession(host)
  await assert.rejects(s.call("ping", { invalid: undefined }), { code: "INVALID_REQUEST", ambiguous: false })
  await assert.rejects(s.call("bridge.session", {}), { code: "INVALID_REQUEST", ambiguous: false })
  await assert.rejects(s.call("ping", {}), { code: "NO_RUNTIME", ambiguous: false })
  await s.close()
})

test("payload validation cannot change a queued request or bypass its byte budget", async t => {
  const ports = fixture(t)
  const s = start(t, { maxPendingBytes: 256, validatePayload: async (_, payload) => {
    payload.nested.text = "x".repeat(512)
    return true
  } })
  const call = s.call("echo", { nested: { text: "safe" } })
  await wait(0)
  const p = ports[0]
  const q = p.messages[0]
  p.respond(q)
  await call
  assert.deepEqual(q.payload, { nested: { text: "safe" } })
})

test("handshake drop and a synchronous posting failure reject unsent writes definitively", async t => {
  const ports = fixture(t, { hello: false })
  const s = start(t)
  const a = s.call("clip.save", {})
  ports[0].drop()
  await assert.rejects(a, {code: "TRANSPORT", ambiguous: false})
  const b = s.call("clip.save", {})
  ports[1].postMessage = () => { throw Error("port rejected the post") }
  ports[1].ready()
  await assert.rejects(b, {code: "TRANSPORT", ambiguous: false})
  assert.ok(ports.every(p => p.closed && !p.messages.length))
})

test("a timed-out validator cannot send stale work after reuse of the ID", async t => {
  const ports = fixture(t)
  const gate = Promise.withResolvers()
  const s = start(t, { validatePayload: (_, p) => p.wait ? gate.promise : true })
  await assert.rejects(s.call("echo", {wait: true}, {id: "same", timeoutMs: 20}),
    {code: "TIMEOUT", ambiguous: false})
  const b = s.call("echo", {value: 2}, {id: "same"})
  gate.resolve(true)
  await wait(0)
  const p = ports[0]
  assert.equal(p.messages.length, 1)
  assert.equal(p.messages[0].payload.value, 2)
  p.respond(p.messages[0])
  assert.equal((await b).data.value, 2)
})

test("a response validator has a deadline and cannot resolve a later call with the same ID", async t => {
  const ports = fixture(t)
  const gate = Promise.withResolvers()
  const s = start(t, { validateData: (_, d) => d.wait ? gate.promise : true })
  const a = s.call("echo", {}, {id: "same", timeoutMs: 40})
  await wait(0)
  const p = ports[0]
  p.respond(p.messages[0], {wait: true})
  await assert.rejects(a, {code: "TIMEOUT", ambiguous: true})
  const b = s.call("echo", {value: 3}, {id: "same"})
  gate.resolve(true)
  p.respond(p.messages[1])
  assert.equal((await b).data.value, 3)
})

function fast(t, options) {
  const s = connect(host, options)
  t.after(() => s.close())
  return s
}

const batchInfo = {host, session: 1, batch: 32}
const echo = q => ({ v:1, id:q.id, receipt:{key:q.idempotency_key},
  ok:true, replayed:false, data:{value:q.payload.value} })

test("connect negotiates once, groups calls made together and preserves individual results", async t => {
  const ports = fixture(t, { hello:false })
  const s = fast(t)
  assert.equal(ports.length,0)
  const first = s.ready()
  const second = s.ready()
  assert.equal(ports.length,1)
  ports[0].ready(batchInfo)
  await Promise.all([first,second,s.ready()])
  const p = ports[0]
  assert.equal(p.messages.length,0)
  const promises = [1,2,3].map(value => s.call("echo",{value}))
  await wait(0)
  assert.equal(p.messages.length,1)
  const frame = p.messages[0]
  assert.deepEqual(frame.map(q=>q.payload.value),[1,2,3])
  const replies = frame.map(echo)
  replies[1].ok = false
  replies[1].error = {code:"bad_payload",message:"Bad title"}
  p.onMessage.emit(replies.reverse())
  const settled = await Promise.allSettled(promises)
  assert.equal(settled[0].value.data.value,1)
  assert.equal(settled[1].reason.code,"bad_payload")
  assert.equal(settled[2].value.data.value,3)
  const last = s.call("ping",{})
  await wait(0)
  assert.equal(p.messages[1].op,"ping")
  p.respond(p.messages[1])
  await last
})

test("0.4 hosts and opt-out connections get only ordinary requests", async t => {
  const ports = fixture(t,{hello:false})
  for (const useBatch of [true,false]) {
    const s = fast(t,{batch:useBatch})
    const calls = [1,2].map(value=>s.call("echo",{value}))
    const p = ports.at(-1)
    p.ready(useBatch ? {host,session:1} : batchInfo)
    await wait(0)
    assert.equal(p.messages.length,2)
    for (const q of p.messages) p.respond(q)
    await Promise.all(calls)
    await s.close()
  }
})

test("negotiated frame width, byte and in-flight limits all apply", async t => {
  const ports = fixture(t,{hello:false})
  const s = fast(t,{maxInFlight:3})
  const calls = [1,2,3,4,5,6].map(value=>s.call("echo",{value}))
  const p = ports[0]
  p.ready({...batchInfo,batch:2})
  await wait(0)
  assert.deepEqual(p.messages.map(q=>Array.isArray(q)?q.length:1),[2,1])
  const finish = msg => p.onMessage.emit(Array.isArray(msg)?msg.map(echo):echo(msg))
  finish(p.messages[0])
  finish(p.messages[1])
  await wait(0)
  for (const frame of p.messages.slice(2)) finish(frame)
  assert.deepEqual((await Promise.all(calls)).map(r=>r.data.value),[1,2,3,4,5,6])
  p.messages.length = 0
  const wide = [1,2,3].map(value=>s.call("echo",{value,text:"Ω".repeat(70000)}))
  await wait(0)
  assert.equal(p.messages.length,3)
  for (const msg of p.messages) { assert.ok(!Array.isArray(msg)); finish(msg) }
  await Promise.all(wide)
})

test("a malformed group cannot resolve any part of that frame", async t => {
  const ports = fixture(t,{hello:false})
  const s = fast(t)
  for (const damage of [r => [r[0],r[0]], r => [r[0],{...r[1],receipt:{key:"wrong"}}],
    r => [r[0],{...r[1],data:{n:Infinity}}], r=>[r[0],{...r[1],data:{x:[undefined]}}],
    r => [r[0],{...r[1],data:{x:"Ω".repeat(524288)}}], () => []]) {
    const promises = [1,2].map(value=>s.call("echo",{value}))
    const p = ports.at(-1)
    p.ready(batchInfo)
    await wait(0)
    p.onMessage.emit(damage(p.messages[0].map(echo)))
    const settled = await Promise.allSettled(promises)
    assert.ok(settled.every(r=>r.reason.code==="INVALID_RESPONSE" && r.reason.ambiguous))
    assert.equal(p.closed,true)
  }
})

test("ready handles timeout, failed handshake, close and retries without writing", async t => {
  const ports = fixture(t,{hello:false})
  const s = fast(t,{timeoutMs:35})
  await assert.rejects(s.ready(),{code:"TIMEOUT",ambiguous:false})
  assert.equal(ports[0].closed,true)
  const broken = s.ready()
  ports[1].drop()
  await assert.rejects(broken,{code:"TRANSPORT",ambiguous:false})
  const next = s.ready()
  await s.close()
  await assert.rejects(next,{code:"CLOSED",ambiguous:false})
  await assert.rejects(s.ready(),{code:"CLOSED",ambiguous:false})
  assert.ok(ports.every(p=>p.closed && !p.messages.length))
})

test("close before the scheduled flush rejects queued calls without posting them", async t => {
  const p = fixture(t,{hello:false})
  const s = fast(t)
  const ready = s.ready()
  p[0].ready(batchInfo)
  await ready
  const promises = [s.call("echo",{value:1}),s.call("echo",{value:2})]
  await s.close()
  for (const promise of promises) await assert.rejects(promise,{code:"CLOSED",ambiguous:false})
  assert.equal(p[0].messages.length,0)
})

test("an earlier deadline can expire a queued member before a posted group", async t => {
  const p = fixture(t,{hello:false})
  const s = fast(t,{maxInFlight:2})
  const first = s.call("echo",{value:1},{timeoutMs:2000})
  const second = s.call("echo",{value:2},{timeoutMs:2000})
  p[0].ready(batchInfo)
  const blocked = s.call("echo",{value:3},{timeoutMs:30})
  await assert.rejects(blocked,{code:"TIMEOUT",ambiguous:false})
  assert.equal(p[0].messages.length,1)
  p[0].onMessage.emit(p[0].messages[0].map(echo))
  assert.deepEqual((await Promise.all([first,second])).map(r=>r.data.value),[1,2])
})

test("one lost member retires the port without repeating successful calls", async t => {
  const p = fixture(t,{hello:false})
  const s = fast(t,{maxInFlight:3})
  const work = [0,1,2].map(value => s.call("echo",{value},{timeoutMs:value===1 ? 35 : 5000}))
  const done = Promise.allSettled(work)
  p[0].ready(batchInfo)
  const frame = p[0].messages[0]
  p[0].onMessage.emit([echo(frame[0])])
  const [a,b,c] = await done
  assert.equal(a.value.data.value,0)
  assert.equal(b.reason.code,"TIMEOUT")
  assert.equal(b.reason.ambiguous,true)
  assert.equal(c.reason.code,"TRANSPORT")
  assert.equal(c.reason.ambiguous,true)
  assert.equal(p.length,1)
  assert.equal(p[0].closed,true)
  assert.equal(p[0].messages.length,1)
})

test("request budget is exact for escaped characters, Unicode and empty objects", async t => {
  const p = fixture(t)
  const id = "short", idempotencyKey = "different"
  for (const payload of [{},{x:"Ω\n🩸\"\\中"},{x:[1,2,false,null,{}]}]) {
    const n = new TextEncoder().encode(JSON.stringify({v:1,id,op:"echo",idempotency_key:idempotencyKey,payload})).length
    const options = {id,idempotencyKey}
    const tooSmall = fast(t,{maxPendingBytes:n-1})
    await assert.rejects(tooSmall.call("echo",payload,options),{code:"QUEUE_FULL",ambiguous:false})
    const exact = fast(t,{maxPendingBytes:n})
    const request = exact.call("echo",payload,options)
    await wait(0)
    p.at(-1).respond(p.at(-1).messages[0])
    await request
    await exact.close()
  }
})

test("a late reply cannot beat the timeout when the event loop was blocked", async t => {
  const ports = fixture(t,{hello:false})
  const s = fast(t,{timeoutMs:1000})
  let now = performance.now()
  t.mock.method(performance,"now",()=>now)
  const call = s.call("echo",{value:1})
  const port = ports[0]
  port.ready(batchInfo)
  now += 1001
  port.respond(port.messages[0])
  await assert.rejects(call,{code:"TIMEOUT",ambiguous:true})
  assert.equal(port.closed,true)
})

test("local validation and prewarming respect elapsed time even before timers run", async t => {
  const ports = fixture(t,{hello:false})
  let now = performance.now()
  t.mock.method(performance,"now",()=>now)
  const s = fast(t,{timeoutMs:1000,validateData:()=>{now+=1001;return true}})
  const warm = s.ready()
  now += 1001
  ports[0].ready(batchInfo)
  await assert.rejects(warm,{code:"TIMEOUT",ambiguous:false})
  assert.equal(ports[0].closed,true)
  const call = s.call("echo",{value:1})
  ports[1].ready(batchInfo)
  ports[1].respond(ports[1].messages[0])
  await assert.rejects(call,{code:"TIMEOUT",ambiguous:true})
  assert.equal(s.connected,true)
})

test("ready on an open connection keeps the current burst together", async t => {
  const ports = fixture(t,{hello:false})
  const s = fast(t)
  const ready = s.ready()
  const p = ports[0]
  p.ready(batchInfo)
  await ready
  const calls = [s.call("echo",{value:1}),s.ready(),s.call("echo",{value:2})]
  await Promise.resolve()
  const done = Promise.allSettled(calls)
  assert.equal(p.messages.length,1)
  p.onMessage.emit(p.messages[0].map(echo))
  assert.ok((await done).every(r=>r.status==="fulfilled"))
})

test("read-only ports pipeline two groups and reject undeclared operations before delivery", async t => {
  const ports = fixture(t, { hello: false })
  for (const readOnly of [[], "echo", ["bad op"], [1]])
    assert.throws(() => connect(host, { readOnly }), TypeError)
  const readOnly = ["echo"]
  const session = fast(t, { readOnly })
  readOnly.push("clip.save")
  await assert.rejects(session.call("clip.save", { title: "blocked" }), { code: "READ_ONLY", ambiguous: false })
  assert.equal(ports.length, 0)
  const work = Array.from({ length: 64 }, (_, value) => session.call("echo", { value }))
  const p = ports[0]
  p.ready(batchInfo)
  assert.deepEqual(p.messages.map(frame => frame.length), [32, 32])
  for (const frame of p.messages.toReversed()) p.onMessage.emit(frame.map(echo))
  const replies = await Promise.all(work)
  assert.deepEqual(replies.map(r => r.data.value), Array.from(work.keys()))
})

test("groups apply backpressure at 32, report partial success and stop on uncertainty", async t => {
  const ports = fixture(t, { hello: false })
  const session = fast(t)
  const requests = Array.from({ length: 100 }, (_, value) => ({ op: "echo", payload: { value } }))
  const groups = session.groups(requests)
  const first = groups.next()
  const port = ports[0]
  port.ready(batchInfo)
  assert.equal(port.messages.length, 1)
  const replies = port.messages[0].map(echo)
  replies[2] = { ...replies[2], ok: false, error: { code: "bad_payload", message: "Wrong field" } }
  port.onMessage.emit(replies)
  const { value } = await first
  assert.equal(value.start, 0)
  assert.equal(value.results.length, 32)
  assert.equal(value.results[0].value.data.value, 0)
  assert.equal(value.results[2].reason.code, "bad_payload")
  assert.equal(value.stop, false)
  assert.equal(port.messages.length, 1)
  const second = groups.next()
  await Promise.resolve()
  port.drop()
  const { value: interrupted } = await second
  assert.equal(interrupted.start, 32)
  assert.ok(interrupted.results.every(r => r.reason.ambiguous))
  assert.equal(interrupted.stop, true)
  assert.equal((await groups.next()).done, true)
  assert.equal(port.messages.length, 2)
  assert.equal(ports.length, 1)
})

test("bounded iteration respects cancellation and refuses an oversized admission window", async t => {
  const ports = fixture(t)
  const session = fast(t, { maxPending: 2 })
  const signal = AbortSignal.abort()
  await assert.rejects(session.groups([{}], { signal }).next(), { name: "AbortError" })
  await assert.rejects(session.groups([], { width: 3 }).next(), RangeError)
  assert.equal(ports.length, 0)
})

test("session status queries preserve the original key, send no payload data and skip app hooks", async t => {
  const ports = fixture(t, { hello: false })
  const session = fast(t, { validatePayload: assert.fail, validateData: assert.fail })
  const status = session.status("clip.save", "original", { id: "check" })
  const port = ports[0]
  port.ready(batchInfo)
  assert.deepEqual(port.messages, [{ v: 1, id: "check", op: "bridge.status",
    payload: { operation: "clip.save" }, idempotency_key: "original" }])
  port.respond(port.messages[0], { state: "recorded_success" })
  assert.equal(await status, "recorded_success")
})

test("independent writers keep a single 32-action budget and don't retry lost groups", async t => {
  const ports = fixture(t, { hello: false })
  assert.throws(() => connectWriters(host, { ports: 3 }), RangeError)
  const writers = connectWriters(host)
  t.after(() => writers.close())
  assert.equal(ports.length, 0)
  const ready = writers.ready()
  assert.equal(ports.length, 4)
  for (const port of ports) port.ready(batchInfo)
  await ready
  const requests = Array.from({ length: 64 }, (_, value) => ({ op: "save", payload: { value } }))
  const waves = writers.groups(requests)
  const first = waves.next()
  await Promise.resolve()
  for (const [i, port] of ports.entries()) {
    assert.equal(port.messages[0].length, 8)
    if (i === 0) port.drop()
    else port.onMessage.emit(port.messages[0].map(echo).reverse())
  }
  const { value: group } = await first
  assert.ok(group.stop)
  for (const [i, result] of group.results.entries()) {
    if (i % 4 === 0) assert.equal(result.reason.ambiguous, true)
    else assert.equal(result.value.data.value, i)
  }
  assert.equal((await waves.next()).done, true)
  await writers.close()
  assert.equal(ports.length, 4)
  assert.ok(ports.every(p => p.messages.length === 1 && p.closed))
})

test("large text streams on Chromium and stays grouped on Firefox with exact byte limits", async t => {
  const p = fixture(t, { hello: false })
  for (const firefox of [false, true]) {
    if (firefox) globalThis.chrome.runtime.getBrowserInfo = () => ({ name: "Firefox" })
    const session = fast(t)
    const work = Array.from({ length: 3 }, (_, n) => session.call("echo", { value: "Ω🩸" + String(n).repeat(65530) }))
    const port = p.at(-1)
    port.ready(batchInfo)
    assert.equal(port.messages.length, firefox ? 1 : 3)
    for (const msg of port.messages) port.onMessage.emit(firefox ? msg.map(echo) : echo(msg))
    const done = await Promise.all(work)
    assert.deepEqual(done.map(r => r.data.value.slice(-1)), ["0", "1", "2"])
    await session.close()
  }
})

test("read-only connections block reserved operations through calls and groups", async t => {
  const ports = fixture(t)
  assert.throws(() => connect(host, {maxInFlight:null}), RangeError)
  const session = fast(t, {readOnly:["ping"]})
  const groups = session.groups([{op:"bridge.status",payload:{operation:"ping"}}])
  const {value} = await groups.next()
  assert.equal(value.results[0].reason.code, "INVALID_REQUEST")
  assert.equal(ports.length, 0)
})

test("a Chromium burst keeps large transfers bounded without reordering smaller calls", async t => {
  const ports = fixture(t, {hello:false})
  const session = fast(t, {readOnly:["echo"]})
  const work = Array.from({length:64}, (_, i) => session.call("echo",
    {value:"Ω🩸" + "x".repeat(i === 10 ? 1 : 65530)}, {id:"q_"+i}))
  const port = ports[0]
  port.ready(batchInfo)
  assert.equal(port.messages.length, 8)
  for (let i = 0; i < work.length; i++) {
    const q = port.messages[i]
    assert.equal(q.id,"q_"+i)
    port.onMessage.emit(echo(q))
  }
  assert.equal((await Promise.all(work)).length, 64)
})

test("10,000 seeded JSON requests fit the exact UTF-8 budget and fail one byte over", async t => {
  const ports = fixture(t)
  const limit = 2048
  const session = start(t, {maxPendingBytes:limit})
  await session.ready()
  let seed = 11407
  function random(bound) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0
    return seed % bound
  }
  function sample() {
    const code = random(0x110000)
    return String.fromCodePoint(code >= 0xd800 && code <= 0xdfff ? 0xfffd : code)
  }
  const tokens = ['"', '\\', 'Ω', '🩸', '漢', 'é', '\u07ff', '\u0800', '\uffff', '\u2028']
  for (let i = 0; i < 10000; i++) {
    const key = i % 17 ? sample() + tokens[random(tokens.length)] : '__proto__'
    const parts = Array.from({length:random(94)}, () => {
      const kind = random(5)
      if (kind === 0) return sample()
      if (kind === 1) return tokens[random(tokens.length)]
      return String.fromCharCode(random(128))
    })
    const value = parts.join('')
    const payload = { [key]: value }
    if (i % 2) payload.fields = [{ quoted: value }, i * 1e-10, null, false, true, [], {}]
    const q = {v:1,id:"a",op:"echo",idempotency_key:"a",payload}
    const remaining = limit - Buffer.byteLength(JSON.stringify(q))
    q.payload[key] += "x".repeat(remaining)
    const result = session.call(q.op,q.payload,{id:q.id})
    const message = ports[0].messages.pop()
    assert.deepEqual(message,q)
    ports[0].respond(message)
    await result
    const tooLarge = { ...q.payload, [key]: q.payload[key] + "!" }
    await assert.rejects(session.call(q.op, tooLarge, {id:q.id}), {code:"QUEUE_FULL"})
  }
})

const compactInfo = { ...batchInfo, compact: 1 }

async function negotiated(t, options, info = compactInfo) {
  const ports = fixture(t, { hello: false })
  const session = fast(t, options)
  const ready = session.ready()
  ports[0].ready(info)
  await ready
  return { session, port: ports[0] }
}

function expand([kind, count, head, unit, tail]) {
  assert.equal(kind, "repeat")
  return JSON.parse(head + unit.repeat(Number(count)) + tail)
}

test("compact calls keep independent outcomes, keys and validators", async t => {
  const checked = []
  const {session,port} = await negotiated(t, {validateData(op,data) {
    checked.push([op, data.value])
    return true
  }})
  const ids = ["one", "two", "three"]
  const done = Promise.allSettled(ids.map(id => session.call("peek", {}, {id})))
  await Promise.resolve()
  assert.deepEqual(port.messages[0], ["empty", "peek", ...ids])
  port.onMessage.emit([["three", {value:3}], {v:1, id:"two", receipt:{key:"two"},
    ok:false, replayed:true, error:{code:"pending",message:"check"}}, ["one", {value:1}]])
  const [a,b,c] = await done
  assert.equal(a.value.receipt.key, "one")
  assert.deepEqual(a.value.error, {code:"", message:""})
  assert.equal(b.reason.code, "pending")
  assert.equal(b.reason.ambiguous, true)
  assert.equal(c.value.id, "three")
  assert.deepEqual(checked, [["peek",3], ["peek",1]])
  assert.equal(session.connected, true)
})

test("different operations, custom keys and nonempty payloads keep the normal envelope", async t => {
  const {session,port} = await negotiated(t)
  for (const args of [["other",{},{}],["read",{},{idempotencyKey:"key"}],["read",{value:"a"},{}]]) {
    const done = Promise.all([session.call("read",{}),session.call(...args)])
    await Promise.resolve()
    const frame = port.messages.shift()
    assert.equal(frame.length, 2)
    assert.equal(frame[1].v, 1)
    port.onMessage.emit(frame.map(q => ({...echo(q),data:{}})))
    await done
  }
})

test("compact replies reject duplicates and forged rows before acknowledging any member", async t => {
  const {session,port} = await negotiated(t)
  const done = Promise.allSettled(["x","y"].map(id => session.call("read", {}, {id})))
  await Promise.resolve()
  port.onMessage.emit([["x",{}],["x",{}]])
  for (const r of await done) {
    assert.equal(r.reason.code, "INVALID_RESPONSE")
    assert.equal(r.reason.ambiguous,true)
  }
  assert.equal(port.closed,true)
})

test("repeat frames preserve Unicode, escapes, metadata and expanded byte budgets", async t => {
  const {session,port} = await negotiated(t, {maxPendingBytes:130000})
  for (const [i, unit] of ["x", "🩸", "Ω\n\"\\a", "名\u0000😀", "\u2028<\u2029", "abc1234"].entries()) {
    const value = "z".repeat(511-i) + unit.repeat(Math.ceil(70000 / Buffer.byteLength(JSON.stringify(unit).slice(1,-1)))) + "🌐"
    const payload = {value, meta:[i, null, true]}
    const id = "r_" + i
    const result = session.call("read", payload, {id,idempotencyKey:"key"})
    payload.meta[0] = -1
    const raw = expand(port.messages.shift())
    assert.deepEqual(raw.payload, {value,meta:[i,null,true]})
    assert.equal(raw.idempotency_key, "key")
    await assert.rejects(session.call("read",{value}),{code:"QUEUE_FULL",ambiguous:false})
    const head = '{"v":1,"id":"' + id + '","receipt":{"key":"key"},"ok":true,"replayed":false,"data":{"value":"'
    port.onMessage.emit(["repeat","20000",head,"🌐",'"}}'])
    assert.equal((await result).data.value, "🌐".repeat(20000))
  }
  await assert.rejects(session.call("read", {value:"🩸".repeat(1048576)}), {code:"TOO_LARGE"})
  await assert.rejects(session.call("read", {value:"\ud800".repeat(66000)}), {code:"INVALID_REQUEST"})
  assert.equal(port.messages.length, 0)
})

test("a legacy session stays on ordinary frames and rejects unnegotiated compact replies", async t => {
  const {session,port} = await negotiated(t, {}, batchInfo)
  const value = "a".repeat(65536)
  const done = session.call("read", {value}, {id:"old"})
  assert.equal(port.messages[0].payload.value,value)
  port.onMessage.emit(echo(port.messages.shift()))
  assert.equal((await done).data.value,value)
  const results = Promise.allSettled(["a","b"].map(id => session.call("peek", {}, {id})))
  await Promise.resolve()
  assert.deepEqual(port.messages[0].map(q => q.id),["a","b"])
  port.onMessage.emit([["a",{}],["b",{}]])
  for (const r of await results) assert.equal(r.reason.code,"INVALID_RESPONSE")
})

test("malformed and over-limit compressed replies retire the port without a retry", async t => {
  const ports = fixture(t,{hello:false})
  const session = fast(t)
  const head = '{"v":1,"id":"q","receipt":{"key":"q"},"ok":true,"replayed":false,"data":{"x":"'
  for (const frame of [
    ["repeat","300000",head,"🌐",'"}}'], ["repeat","9999999999",head,"x",'"}}'],
    ["repeat","2",head,"",'"}}'], ["repeat","2",head,"\ud800",'"}}'],
    ["repeat","two",head,"x",'"}}'], ["repeat","2",head,"x",""],
    ["repeat","2",head.replace('"q"','"z"'),"x",'"}}'],
    ["repeat","2",head,"x",'"}}',"extra"], ["repeat","2",head,"x"," ".repeat(262144)]
  ]) {
    const call = session.call("read",{value:"q".repeat(65536)},{id:"q"})
    const port = ports.at(-1)
    port.ready(compactInfo)
    assert.equal(port.messages[0][0], "repeat")
    port.onMessage.emit(frame)
    await assert.rejects(call,{code:"INVALID_RESPONSE",ambiguous:true})
    assert.equal(port.messages.length,1)
    assert.equal(port.closed,true)
  }
})

test("ordinary Chromium frames pair eagerly, drain the odd tail and never exceed the large window", async t => {
  const {session, port} = await negotiated(t)
  // A unique sequence of numbers cannot be represented by a repeating span.
  const value = Array.from({length:16000},(_,n) => String(n).padStart(5,"0")).join("")
  const work = Array.from({length:13}, (_,i) => session.call("read", {value}, {id:"id_"+i}))
  assert.deepEqual(port.messages.map(frame => frame.length),[2,2,2,2])
  const ids = []
  while (ids.length < work.length) {
    const posted = port.messages.flat()
    assert.ok(posted.length > 0 && posted.length <= 8)
    assert.ok(posted.every(q => q.payload.value === value))
    const frame = port.messages.shift()
    if (Array.isArray(frame)) {
      ids.push(...frame.map(q => q.id))
      port.onMessage.emit(frame.map(echo))
    } else {
      ids.push(frame.id)
      port.onMessage.emit(echo(frame))
    }
  }
  assert.deepEqual(ids, (await Promise.all(work)).map(r => r.id))
  const lone = session.call("read",{value},{id:"lone"})
  await Promise.resolve()
  port.onMessage.emit(echo(port.messages.shift()))
  assert.equal((await lone).id,"lone")
})

test("a byte changed inside a long repeating span survives transport exactly", async t => {
  const {session,port} = await negotiated(t)
  const unit = "🌟\\\nΩ"
  const text = unit.repeat(9000)
  for (const index of [0, 512, 4000, 4450, 8999]) {
    const value = unit.repeat(index) + "X" + text.slice(index * unit.length)
    const pending = session.call("read",{value})
    await Promise.resolve()
    const packet = port.messages.shift()
    const request = Array.isArray(packet) ? expand(packet) : packet
    assert.equal(request.payload.value,value)
    port.onMessage.emit(echo(request))
    assert.equal((await pending).data.value, value)
  }
})

test("batch false keeps ordinary frames even with a compact host", async t => {
  const {session,port} = await negotiated(t, {batch:false})
  const text = "b".repeat(70000)
  const results = Promise.all([session.call("read",{}), session.call("read",{}),
    session.call("read",{value:text})])
  assert.equal(port.messages.length,3)
  for (const q of port.messages) {
    assert.equal(q.v,1)
    port.onMessage.emit({...echo(q),data:q.payload})
  }
  assert.deepEqual((await results).map(r => r.data), [{},{},{value:text}])
})

test("a deadline crossed during compact reply decoding retires the port", async t => {
  const {session,port} = await negotiated(t, {timeoutMs:1000})
  let now = performance.now()
  t.mock.method(performance,"now",()=>now)
  const call = session.call("store", {value:"a".repeat(70000)}, {id:"save"})
  assert.equal(port.messages[0][0],"repeat")
  const parse = JSON.parse
  const decoder = t.mock.method(JSON,"parse",text => {
    const reply = parse(text)
    now += 1001
    return reply
  })
  const head = '{"v":1,"id":"save","receipt":{"key":"save"},"ok":true,"replayed":false,"data":{"s":"'
  port.onMessage.emit(["repeat","70000",head,"b",'"}}'])
  decoder.mock.restore()
  await assert.rejects(call, {code:"TIMEOUT",ambiguous:true})
  assert.equal(port.closed,true)
  assert.equal(port.messages.length,1)
})

test("a local encoding exception releases the request ID and budget without posting", async t => {
  const {session,port} = await negotiated(t, {maxPending:1})
  const stringify = JSON.stringify
  const codec = t.mock.method(JSON, "stringify", value => {
    if (value?.op === "store") throw new RangeError("Encoding failed")
    return stringify(value)
  })
  const failed = session.call("store", {value:"a".repeat(70000)}, {id:"save"})
  codec.mock.restore()
  await assert.rejects(failed, {code:"INVALID_REQUEST",ambiguous:false})
  assert.equal(port.messages.length,0)
  const next = session.call("store",{value:1},{id:"save"})
  await Promise.resolve()
  port.onMessage.emit(echo(port.messages.shift()))
  assert.equal((await next).data.value,1)
})
