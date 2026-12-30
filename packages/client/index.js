const REQUEST_LIMIT = 4 * 1024 * 1024
const RESPONSE_LIMIT = 1024 * 1024
const STATUS = "bridge.status"
const lookup = Symbol(STATUS)
const SESSION = "bridge.session"
const token = /^[a-z0-9_-]{1,64}$/
const nativeName = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

export class BridgeError extends Error {
  constructor(code, message, { id, idempotencyKey, ambiguous = false, cause } = {}) {
    super(message, { cause })
    this.name = "BridgeError"
    this.code = code
    this.id = id
    this.idempotencyKey = idempotencyKey
    this.ambiguous = ambiguous
  }
}

function checkSize(size, limit) {
  if (!Number.isInteger(limit) || limit <= 0 || limit > 0xffffffff)
    throw new RangeError("Invalid frame limit")
  if (size > limit) throw new RangeError("Native message is too large")
  if (!size) throw new RangeError("Empty native message")
}

function strictJSON(key, value) {
  const kind = typeof value
  if ((key && !key.isWellFormed()) || (kind === "string" && !value.isWellFormed()))
    throw new TypeError("Expected well-formed Unicode")
  if (kind === "object" && value !== null && !Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw new TypeError("Expected a plain JSON object")
  } else if (kind === "undefined" || kind === "function" || kind === "symbol" || kind === "bigint" ||
      (kind === "number" && (!Number.isFinite(value) || Object.is(value, -0)))) throw new TypeError("Expected JSON values")
  return value
}

// IDs, operations and keys have already passed the ASCII token checks. Only
// the payload can need escaping or multibyte encoding.
const ENVELOPE_BYTES = '{"v":1,"id":"","op":"","idempotency_key":"","payload":}'.length

// JSON sizes per UTF-16 code unit. A verified surrogate pair uses two bytes per half.
const widths = new Uint8Array(65536).fill(3)
widths.fill(2, 0, 2048)
widths.fill(1, 0, 128)
widths.fill(6, 0, 32)
widths.fill(2, 0xd800, 0xe000)
for (const ch of [8, 9, 10, 12, 13, 34, 92]) widths[ch] = 2

// The length includes the opening and closing quotes. Most strings need
// no escaping. Count dense text directly after the first 32 special units.
function quotedSize(text) {
  if (!text.isWellFormed()) throw new TypeError("Expected well-formed Unicode")
  const special = /[\x00-\x1f"\\\x80-\uffff]/g
  let size = text.length + 2
  for (let hits = 0; special.test(text); hits++) {
    const index = special.lastIndex - 1
    if (hits === 32) {
      for (let i = index; i < text.length; i++) size += widths[text.charCodeAt(i)] - 1
      break
    }
    size += widths[text.charCodeAt(index)] - 1
  }
  return size
}

// Copy only data properties and count their wire bytes in the same pass.
// No getters, conversion hooks or shared mutable objects cross this boundary.
function snapshotOf(payload, limit = REQUEST_LIMIT) {
  let size = 0, packable = false
  const ancestors = []
  function copy(value, fields) {
    if (typeof value === "string") {
      const run = repeatedSpan(value)
      if (run) {
        packable = true
        size += quotedSize(run.head) + (quotedSize(run.unit) - 2) * run.count + quotedSize(run.tail) - 2
      } else size += quotedSize(value)
      return value
    }
    strictJSON("", value)
    if (value === null || typeof value !== "object") {
      size += String(value).length
      return value
    }

    if (ancestors.includes(value)) throw new TypeError("Circular JSON input")
    ancestors.push(value)
    const array = Array.isArray(value)
    const result = array ? [] : {}
    let count = 0
    size += 2
    for (const key of fields ?? Reflect.ownKeys(value)) {
      if (array && key === "length") continue
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (typeof key !== "string" || !field?.enumerable || !("value" in field))
        throw new TypeError("Expected enumerable JSON data properties")
      if (count) size++ // comma
      count++
      if (array) {
        if (key !== String(result.length)) throw new TypeError("Expected a dense array")
        result.push(copy(field.value))
      } else {
        size += quotedSize(key) + 1
        const item = copy(field.value)
        if (key === "__proto__") Object.defineProperty(result, key, { ...field, value: item })
        else result[key] = item
      }
      if (size > limit) throw new RangeError("Native message is too large")
    }
    if (array && count !== value.length) throw new TypeError("Expected a dense array")
    ancestors.pop()
    return result
  }
  const fields = isObject(payload) ? Reflect.ownKeys(payload) : undefined
  if (fields?.length === 0) {
    strictJSON("", payload)
    checkSize(2, limit)
    return { value: {}, size: 2, packable: false }
  }
  const value = copy(payload, fields)
  checkSize(size, limit)
  return { value, size, packable }
}

// The browser already decoded the reply. A conservative bound usually
// proves it fits without constructing another potentially large JSON string.
function replyBound(value, grouped) {
  if (value === null) return 4
  switch (typeof value) {
    case "string":
      if (!value.isWellFormed()) throw new TypeError("Expected well-formed Unicode")
      // Controls can expand to six bytes. Other valid code units need at most three.
      return 2 + value.length * (grouped && value.length >= 8192 && !/[\x00-\x1f]/.test(value) ? 3 : 6)
    case "boolean": return 5
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("Expected a finite number")
      return 25
    case "object": {
      let bytes = 2
      if (Array.isArray(value)) {
        for (const item of value) bytes += 1 + replyBound(item, grouped)
      } else {
        const proto = Object.getPrototypeOf(value)
        if (proto !== Object.prototype && proto !== null) throw new TypeError("Expected a plain JSON object")
        for (const key in value) if (Object.hasOwn(value, key)) {
          if (!key.isWellFormed()) throw new TypeError("Expected well-formed Unicode")
          bytes += 4 + 6 * key.length + replyBound(value[key], grouped)
        }
      }
      return bytes
    }
    default: throw new TypeError("Expected JSON values")
  }
}

function checkResponseSize(value, grouped = false) {
  if (replyBound(value, grouped) > RESPONSE_LIMIT) snapshotOf(value, RESPONSE_LIMIT)
}

// The browser handles this framing itself. These helpers are for stdio adapters.
export function encodeFrame(value, limit = REQUEST_LIMIT) {
  const snapshot = snapshotOf(value, limit)
  const frame = new Uint8Array(4 + snapshot.size)
  new DataView(frame.buffer).setUint32(0, snapshot.size, littleEndian)
  const text = JSON.stringify(snapshot.value)
  const { read, written } = encoder.encodeInto(text, frame.subarray(4))
  if (read !== text.length || written !== snapshot.size) throw new Error("Inconsistent native frame size")
  return frame
}

export function decodeFrame(frame, limit = RESPONSE_LIMIT) {
  if (!(frame instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array")
  if (frame.length < 4) throw new RangeError("Incomplete native frame header")
  const size = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, littleEndian)
  checkSize(size, limit)
  if (frame.length !== 4 + size) throw new RangeError("Native frame length mismatch")
  return JSON.parse(decoder.decode(frame.subarray(4)), strictJSON)
}

function sendNative(host, request) {
  const firefox = globalThis.browser?.runtime
  if (firefox?.sendNativeMessage) return firefox.sendNativeMessage(host, request)
  const chrome = globalThis.chrome?.runtime
  if (!chrome?.sendNativeMessage)
    throw new BridgeError("NO_RUNTIME", "Native messaging is unavailable in this extension context.", {
      id: request.id, idempotencyKey: request.idempotency_key
    })
  return new Promise((resolve, reject) => {
    chrome.sendNativeMessage(host, request, reply => {
      const error = chrome.lastError
      if (error) reject(new Error(error.message))
      else resolve(reply)
    })
  })
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function validToken(value) {
  return typeof value === "string" && token.test(value)
}

function checkEnvelope(reply, request, checkedFrame = false) {
  if (!checkedFrame) checkResponseSize(reply)
  if (!isObject(reply) || reply.v !== 1 || reply.id !== request.id ||
      typeof reply.ok !== "boolean" || typeof reply.replayed !== "boolean" ||
      reply.receipt?.key !== request.idempotency_key) throw new Error("Invalid native reply")
  if (!reply.ok) {
    if (!isObject(reply.error) || typeof reply.error.code !== "string" || !reply.error.code ||
        typeof reply.error.message !== "string") throw new Error("Invalid host error")
  } else if (!isObject(reply.data)) throw new Error("Incomplete native reply")
}

function checkOptions(host, validatePayload, validateData) {
  if (typeof host !== "string" || !nativeName.test(host))
    throw new BridgeError("INVALID_HOST", "Invalid native host name.")
  for (const validate of [validatePayload, validateData]) {
    if (validate !== undefined && typeof validate !== "function") throw new TypeError("Expected validation functions")
  }
}

function validOperation(op) {
  return typeof op === "string" && op !== SESSION && op !== STATUS && op.length <= 64 && nativeName.test(op)
}

function prepare(op, payload, options, timeoutMs, snapshotPayload = snapshotOf) {
  const start = performance.now()
  const { id = crypto.randomUUID(), idempotencyKey = id, timeoutMs: delay = timeoutMs } = options
  const context = { id, idempotencyKey }
  if (!validToken(id) || !validToken(idempotencyKey) ||
      (op !== lookup && !validOperation(op)) || !isObject(payload) ||
      !Number.isInteger(delay) || delay < 1 || delay > 2147483647)
    throw new BridgeError("INVALID_REQUEST", "Invalid operation, payload, ID, key or timeout.", context)

  if (op === lookup) op = STATUS
  let request, size, snapshot
  try {
    snapshot = snapshotPayload(payload)
    size = ENVELOPE_BYTES + id.length + op.length + idempotencyKey.length + snapshot.size
    checkSize(size, REQUEST_LIMIT)
    request = { v: 1, id, op, idempotency_key: idempotencyKey, payload: snapshot.value }
  } catch (cause) {
    const tooLarge = cause instanceof RangeError
    throw new BridgeError(tooLarge ? "TOO_LARGE" : "INVALID_REQUEST",
      tooLarge ? "The request exceeds 4 MiB." : "The payload must be a JSON object.",
      { ...context, cause })
  }
  return { request, context, deadline: start + delay, size, empty: snapshot.size === 2, packable: snapshot.packable }
}

function hostError(reply, context) {
  const { code, message } = reply.error
  // A handler can finish a write before its result exceeds the wire limit.
  return new BridgeError(code, message, { ...context, ambiguous: code === "pending" || code === "too_large" })
}

function timeoutError(context, sent) {
  const message = sent ? "The call timed out. The operation may have completed."
    : "The call timed out before it was sent."
  return new BridgeError("TIMEOUT", message, { ...context, ambiguous: sent })
}

async function validateInput(validate, request, context) {
  try {
    if (await validate(request.op, structuredClone(request.payload)) !== true)
      throw new TypeError("Payload did not match the operation")
  } catch (cause) {
    throw new BridgeError("INVALID_REQUEST", "Invalid payload for " + request.op + ".", { ...context, cause })
  }
}

async function validateOutput(validate, request, context, reply) {
  try {
    if (await validate(request.op, reply.data) !== true) throw new Error("Incomplete native reply")
  } catch (cause) {
    throw new BridgeError("INVALID_RESPONSE", "Invalid reply data.", { ...context, ambiguous: true, cause })
  }
}

function statusFor(call) {
  return async (operation, key, { id, timeoutMs } = {}) => {
    if (!validToken(key) || !validOperation(operation))
      throw new BridgeError("INVALID_REQUEST", "Expected an operation and its original key.", { id, idempotencyKey: key })
    const reply = await call(lookup, { operation }, { id, timeoutMs, idempotencyKey: key })
    const { state } = reply.data
    if (reply.replayed || Object.keys(reply.data).length !== 1 || !["recorded_success", "recorded_failure", "unconfirmed"].includes(state))
      throw new BridgeError("INVALID_RESPONSE", "Invalid receipt status.", { id: reply.id, idempotencyKey: key })
    return state
  }
}

export function createClient(host, { timeoutMs = 30000, send = sendNative, validatePayload, validateData } = {}) {
  checkOptions(host, validatePayload, validateData)
  if (typeof send !== "function") throw new TypeError("send must be a function")

  async function call(op, payload, options = {}) {
    const { request, context, deadline } = prepare(op, payload, options, timeoutMs)
    let timer, sent = false
    const timeout = new Promise((_, reject) => {
      function tick() {
        const remaining = deadline - performance.now()
        if (remaining <= 0) reject(timeoutError(context, sent))
        else timer = setTimeout(tick, Math.ceil(remaining))
      }
      tick()
    })

    // A timer cannot interrupt synchronous code or cancel a validator.
    function checkDeadline() {
      if (performance.now() >= deadline) throw timeoutError(context, sent)
    }

    async function invoke() {
      if (validatePayload && op !== lookup) await validateInput(validatePayload, request, context)
      checkDeadline()
      sent = true
      let reply
      try {
        reply = await send(host, request)
      } catch (cause) {
        if (cause instanceof BridgeError) throw cause
        const hint = send === sendNative ? " Check host registration and the extension ID." : ""
        throw new BridgeError("TRANSPORT", "Native messaging failed for " + host + "." + hint,
          { ...context, ambiguous: true, cause })
      }
      checkDeadline()
      try {
        checkEnvelope(reply, request)
      } catch (cause) {
        throw new BridgeError("INVALID_RESPONSE", "The host sent an invalid reply.",
          { ...context, ambiguous: true, cause })
      }
      if (!reply.ok) throw hostError(reply, context)
      if (validateData && op !== lookup) await validateOutput(validateData, request, context, reply)
      return reply
    }

    try {
      return await Promise.race([timeout, invoke()])
    } finally {
      clearTimeout(timer)
      checkDeadline()
    }
  }
  return { call, status: statusFor(call) }
}

// A session owns one native port. The handshake is read-only so an older host
// cannot receive a write before we know it can answer more than one frame.
const GROUP_BYTES = 256 * 1024
const GROUP_SIZE = 32
const LARGE_REQUEST = 64 * 1024
const LARGE_WINDOW = 8

// Probe the middle so arbitrary metadata and suffixes don't hide a run.
// Grow it in both directions with byte-exact comparisons. The initial
// boundary cannot split a surrogate pair, so neither can a matching copy.
function repeatedSpan(text) {
  const n = text.length
  if (n < 16384) return
  let start = Math.floor(n / 2)
  const first = text.charCodeAt(start)
  if (first >= 0xdc00 && first < 0xe000) start++
  const probe = text.slice(start, start + 64)
  const width = text.slice(start, start + 4096).indexOf(probe, 1)
  if (width < 0) return
  let end = start + width
  let step = width
  while (step * 2 <= n) step *= 2
  for (; step >= width; step /= 2) {
    if (step <= start && text.slice(start - step, start) === text.slice(start - step + width, start + width))
      start -= step
    if (end + step <= n && text.slice(end, end + step) === text.slice(end - width, end + step - width))
      end += step
  }
  if (end - start < n * 0.75) return
  return { head: text.slice(0, start), unit: text.slice(start, start + width), count: (end - start) / width, tail: text.slice(end) }
}

function packRequest(entry) {
  const run = repeatedSpan(JSON.stringify(entry.request))
  if (!run) return
  const frame = ["repeat", String(run.count), run.head, run.unit, run.tail]
  const size = encoder.encode(JSON.stringify(frame)).length
  if (size <= GROUP_BYTES && size * 2 < entry.size) return frame
}

function unpackReply(frame) {
  const [, count, head, unit, tail] = frame
  if (frame.length !== 5 || typeof count !== "string" || !/^[1-9][0-9]{0,6}$/.test(count) ||
      +count < 2 || !unit || !frame.every(s => typeof s === "string" && s.length <= GROUP_BYTES && s.isWellFormed()))
    throw new Error("Invalid repeat packet")
  const bytes = encoder.encode(unit).length
  if (bytes > 16384 || bytes * +count + encoder.encode(head).length + encoder.encode(tail).length > RESPONSE_LIMIT ||
      encoder.encode(JSON.stringify(frame)).length > GROUP_BYTES) throw new Error("Repeat packet exceeds limit")
  return JSON.parse(head + unit.repeat(+count) + tail)
}

function correlate(reply, connection, pending) {
  const { width, compact } = connection
  if (compact && Array.isArray(reply) && reply[0] === "repeat") {
    reply = unpackReply(reply)
    if (!isObject(reply) || !pending.get(reply.id)?.packed) throw new Error("Unexpected compressed reply")
  }
  const grouped = Array.isArray(reply)
  const list = grouped ? reply : [reply]
  const entries = []
  if (grouped) {
    if (width < 2 || !list.length || list.length > width) throw new Error("Unexpected group size")
    for (let i = 0; i < list.length; i++) {
      const row = list[i]
      if (!Array.isArray(row)) continue
      const [id, data] = row
      if (row.length !== 2 || !pending.get(id)?.group?.empty) throw new Error("Unexpected compact reply")
      list[i] = { v: 1, id, ok: true, replayed: false, receipt: { key: id }, data,
        error: { code: "", message: "" } }
    }
    checkResponseSize(list, true)
  }
  // Check the complete frame before acknowledging any part of it. Large
  // results from a group may arrive across multiple bounded frames.
  for (const item of list) {
    const entry = pending.get(item?.id)
    if (entry?.phase !== "posted" || entries.includes(entry)) throw new Error("Unknown or duplicate response ID")
    if (grouped && (!entry.group || (entries.length && entries[0].group !== entry.group)))
      throw new Error("Unrelated replies in group")
    checkEnvelope(item, entry.request, grouped)
    entries.push(entry)
  }
  return { list, entries }
}

function readOperations(operations) {
  if (!Array.isArray(operations) || !operations.length || !operations.every(validOperation))
    throw new TypeError("readOnly must name the operations this connection may call")
  return new Set(operations)
}

const stopCodes = new Set(["TRANSPORT", "CLOSED", "UNSUPPORTED_SESSION", "TIMEOUT",
  "INVALID_RESPONSE", "NO_RUNTIME", "QUEUE_FULL"])

function groupsFor(call, limit) {
  return async function* groups(requests, { width = limit, signal } = {}) {
    if (!Array.isArray(requests)) throw new TypeError("Expected an array of requests")
    if (!Number.isInteger(width) || width < 1 || width > limit)
      throw new RangeError("Choose a width between 1 and " + limit)
    const count = requests.length
    for (let start = 0; start < count; start += width) {
      signal?.throwIfAborted()
      const wave = []
      for (let i = start; i < Math.min(count, start + width); i++) {
        try {
          const { op, payload, options } = requests[i]
          wave.push(call(op, payload, options))
        } catch (error) {
          wave.push(Promise.reject(error))
        }
      }
      const results = await Promise.allSettled(wave)
      const stop = results.some(r => r.status === "rejected" &&
        (r.reason?.ambiguous || stopCodes.has(r.reason?.code)))
      yield { start, results, stop }
      if (stop) return
    }
  }
}

// Keep the advanced queue controls available without requiring them for bursts.
export function connect(host, options = {}) {
  const { maxInFlight = options.readOnly === undefined ? GROUP_SIZE : 64 } = options
  return createSession(host, { batch: true, ...options, maxInFlight })
}

// Each port owns a distinct native process. Only use for independent actions.
// The aggregate in-flight limit stays at 32, even with four writers.
export function connectWriters(host, { ports = 4, idleMs, timeoutMs, validatePayload, validateData } = {}) {
  if (ports !== 2 && ports !== 4) throw new RangeError("Choose two or four independent writers")
  const writers = Array.from({ length: ports }, () => connect(host, {
    idleMs, timeoutMs, validatePayload, validateData,
    maxInFlight: GROUP_SIZE / ports, maxPending: 64 / ports, maxPendingBytes: REQUEST_LIMIT
  }))
  let index = 0
  function distribute(op, payload, options) {
    const writer = writers[index]
    index = (index + 1) % ports
    return writer.call(op, payload, options)
  }
  return {
    groups: groupsFor(distribute, GROUP_SIZE),
    async ready() { await Promise.all(writers.map(writer => writer.ready())) },
    async close() { await Promise.all(writers.map(writer => writer.close())) }
  }
}

// The native port authenticates the caller and negotiates once per connection.
function nativeChannel(runtime, host, callbacks, { op = SESSION, attach }) {
  const { ready, receive, fail } = callbacks
  const id = crypto.randomUUID()
  const hello = { v: 1, id, op, idempotency_key: id, payload: {} }
  const port = runtime.connectNative(host)
  const wire = attach ? attach(port, callbacks) : {
    start: ready, receive, post: frame => port.postMessage(frame)
  }
  let negotiating = true
  function message(reply) {
    if (!negotiating) return wire.receive(reply)
    try {
      checkEnvelope(reply, hello)
      if (!reply.ok || reply.replayed || reply.data.host !== host || reply.data.session !== 1)
        throw new Error("Missing session capability")
    } catch (cause) {
      fail("UNSUPPORTED_SESSION", "Check the host name and upgrade the host to support sessions.", cause)
      return
    }
    negotiating = false
    wire.start(reply.data)
  }
  function drop() {
    const reason = runtime.lastError?.message ?? port.error?.message ?? "Host disconnected"
    fail("TRANSPORT", "Lost connection to " + host + ". Check registration and the extension ID.", new Error(reason))
  }
  return {
    start() {
      port.onMessage.addListener(message)
      port.onDisconnect.addListener(drop)
      port.postMessage(hello)
    },
    post: wire.post,
    close() {
      port.onMessage.removeListener(message)
      port.onDisconnect.removeListener(drop)
      wire.close?.()
      try { port.disconnect() } catch { /* already disconnected */ }
    }
  }
}

export function createSession(host, options = {}) {
  return session(host, options, {})
}

function session(host, {
  idleMs = 15000, timeoutMs = 30000, maxInFlight = 4, maxPending = 64,
  maxPendingBytes = 8 * 1024 * 1024, batch = false, readOnly, validatePayload, validateData, send
}, transport) {
  const { largeWindow = LARGE_WINDOW, snapshot } = transport
  checkOptions(host, validatePayload, validateData)
  if (typeof batch !== "boolean") throw new TypeError("batch must be a boolean")
  if (send !== undefined) throw new TypeError("Custom send is only available on createClient")
  for (const [option, value] of Object.entries({ idleMs, timeoutMs, maxInFlight, maxPending, maxPendingBytes })) {
    if (!Number.isInteger(value) || value < 1 || value > 2147483647)
      throw new RangeError("Invalid " + option)
  }

  const reads = readOnly === undefined ? undefined : readOperations(readOnly)

  // Map order is admission order, including asynchronous payload checks.
  const pending = new Map()
  let bytes = 0, inFlight = 0, closed = false, connection, idle, warming
  let alarm, nextDeadline = Infinity

  function detach() {
    clearTimeout(idle)
    const c = connection
    connection = undefined
    c?.channel.close()
  }

  function settle(entry, error, reply) {
    if (pending.get(entry.context.id) !== entry) return false
    pending.delete(entry.context.id)
    bytes -= entry.size
    if (!pending.size) {
      clearTimeout(alarm)
      nextDeadline = Infinity
    }
    if (entry.phase === "posted") inFlight--
    if (error) entry.reject(error)
    else entry.resolve(reply)
    return true
  }

  function failure(entry, code, message, cause) {
    const ambiguous = entry.phase === "posted" || entry.phase === "verifying"
    return new BridgeError(code, message, { ...entry.context, ambiguous, cause })
  }

  function warmed(error) {
    if (!warming) return
    const w = warming
    warming = undefined
    clearTimeout(w.timer)
    if (error) w.reject(error)
    else w.resolve()
  }

  function reset(code, message, cause) {
    detach()
    if (warming) warmed(new BridgeError(code, message, { cause }))
    for (const entry of pending.values()) {
      // An already correlated reply can finish its local validator independently.
      if (entry.phase !== "verifying" || closed)
        settle(entry, failure(entry, code, message, cause))
    }
  }

  // One alarm covers the whole queue. If its owner already settled, the
  // alarm simply re-arms for the earliest remaining deadline.
  function arm(deadline) {
    if (deadline >= nextDeadline) return
    nextDeadline = deadline
    clearTimeout(alarm)
    alarm = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())))
  }

  function expire(resume = true) {
    clearTimeout(alarm)
    nextDeadline = Infinity
    const now = performance.now()
    let posted = false, next = Infinity
    for (const entry of pending.values()) {
      if (entry.deadline > now) {
        next = Math.min(next, entry.deadline)
        continue
      }
      if (entry.phase === "posted") posted = true
      settle(entry, timeoutError(entry.context, entry.phase === "posted" || entry.phase === "verifying"))
    }
    if (posted) reset("TRANSPORT", "Session closed after an in-flight timeout.")
    else if (resume) pump()
    if (pending.size) arm(next)
  }

  function finish(entry, error, reply) {
    if (performance.now() >= nextDeadline) expire()
    if (settle(entry, error, reply)) pump()
  }

  async function verify(entry, reply) {
    try {
      await validateOutput(validateData, entry.request, entry.context, reply)
      finish(entry, undefined, reply)
    } catch (error) {
      finish(entry, error)
    }
  }

  function receive(c, reply) {
    if (c !== connection) return
    // Task queues can deliver a message before an overdue timer. Never let
    // that acknowledge an expired write or post new work while correlating it.
    const now = performance.now()
    if (now >= nextDeadline) {
      expire(false)
      if (c !== connection) return
    }
    let frame
    try {
      frame = correlate(reply, c, pending)
    } catch (cause) {
      reset("INVALID_RESPONSE", "The host sent an invalid session reply.", cause)
      return
    }
    if (performance.now() >= nextDeadline) {
      expire(false)
      if (c !== connection) return
    }
    const { list, entries } = frame
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i], item = list[i]
      if (pending.get(entry.context.id) !== entry) continue
      if (!item.ok) settle(entry, hostError(item, entry.context))
      else if (!validateData || entry.request.op === STATUS) settle(entry, undefined, item)
      else {
        entry.phase = "verifying"
        inFlight--
        verify(entry, item)
      }
    }
    pump()
  }

  function ready(c, data) {
    if (c !== connection) return
    const now = performance.now()
    if (now >= nextDeadline) {
      expire(false)
      if (c !== connection) return
    }
    if (warming && now >= warming.deadline) {
      reset("TIMEOUT", "Session negotiation timed out before any operation was sent.")
      return
    }
    c.compact = batch && data.compact === 1
    const limit = data.batch
    c.width = batch && Number.isInteger(limit) && limit > 1 ? Math.min(limit, GROUP_SIZE, maxInFlight) : 1
    c.opening = false
    warmed()
    pump()
  }

  function open(retried = false) {
    const browser = globalThis.browser?.runtime
    const runtime = browser?.connectNative ? browser : globalThis.chrome?.runtime
    if (!runtime?.connectNative) {
      reset("NO_RUNTIME", "Native messaging is unavailable in this extension context.")
      return
    }
    try {
      const c = { opening: true, streamLarge: typeof runtime.getBrowserInfo !== "function" }
      c.channel = nativeChannel(runtime, host, {
        ready: data => ready(c, data),
        receive: reply => receive(c, reply),
        retrySetup: cause => {
          if (c !== connection) return
          if (!c.opening || retried) return reset("TRANSPORT", "Could not establish the session.", cause)
          // Keep the original deadlines. No application frame has been posted.
          detach()
          open(true)
        },
        fail: (code, message, cause) => {
          if (c === connection) reset(code, message, cause)
        }
      }, transport)
      connection = c
      c.channel.start()
    } catch (cause) {
      reset("TRANSPORT", "Could not connect to " + host + ". Check registration and the extension ID.", cause)
    }
  }

  function post(c, entries) {
    const first = entries[0]
    const group = entries.length > 1 ? { empty: c.compact && entries.every(entry => entry.empty &&
      entry.request.op === first.request.op && entry.request.id === entry.request.idempotency_key) } : undefined
    let frame
    if (group?.empty) frame = ["empty", first.request.op, ...entries.map(e => e.request.id)]
    else if (group) frame = entries.map(e => e.request)
    else {
      if (c.compact && first.packable && first.size >= LARGE_REQUEST) {
        try {
          frame = packRequest(first)
        } catch (cause) {
          settle(first, new BridgeError("INVALID_REQUEST", "Could not encode the request.", { ...first.context, cause }))
          return true
        }
        first.packed = !!frame
        if (performance.now() >= first.deadline) {
          settle(first, timeoutError(first.context, false))
          return true
        }
      }
      frame ??= first.request
    }
    for (const entry of entries) {
      entry.phase = "posted"
      entry.group = group
    }
    inFlight += entries.length
    try {
      c.channel.post(frame)
      return c === connection
    } catch (cause) {
      // A synchronous postMessage exception means this frame never left.
      for (const entry of entries) entry.phase = "queued"
      inFlight -= entries.length
      reset("TRANSPORT", "Could not post the request to " + host + ".", cause)
      return false
    }
  }

  // Repetitive data can travel in one compact packet. On Chromium, pair
  // ordinary large requests only if both can fit in one 256 KiB group.
  function singleFrame(c, entry) {
    return entry.size >= LARGE_REQUEST && ((c.compact && entry.packable) ||
      (c.streamLarge && (!c.compact || entry.size >= GROUP_BYTES / 2)))
  }

  function pump() {
    if (closed) return
    if (connection) connection.gathering = false
    if (!pending.size) {
      if (warming) return
      if (connection?.opening) detach()
      else if (connection) {
        clearTimeout(idle)
        idle = setTimeout(detach, idleMs)
      }
      return
    }
    if (connection?.opening || inFlight >= maxInFlight) return
    const c = connection
    let frame = [], size = 1, largePair = false
    for (const entry of pending.values()) {
      if (entry.phase === "checking") break
      if (entry.phase !== "queued") continue
      if (performance.now() >= entry.deadline) {
        settle(entry, timeoutError(entry.context, false))
        continue
      }
      if (!c) return open()
      const single = singleFrame(c, entry)
      const large = single || (c.streamLarge && entry.size >= LARGE_REQUEST)
      if (frame.length && (single || (large && !largePair) || size + entry.size + 1 > GROUP_BYTES)) {
        if (!post(c, frame)) return
        frame = []
        size = 1
      }
      if (large && inFlight >= largeWindow) return
      if (!frame.length) largePair = large
      frame.push(entry)
      size += entry.size + 1 // leading bracket plus commas and trailing bracket
      const windowFull = largePair && (frame.length === 2 || frame.length + inFlight >= largeWindow)
      if (single || windowFull || frame.length >= c.width || frame.length + inFlight >= maxInFlight) {
        if (!post(c, frame)) return
        if (inFlight >= maxInFlight) return
        frame = []
        size = 1
      }
    }
    if (frame.length) post(c, frame)
    if (!pending.size) pump()
  }

  function schedule(entry) {
    const c = connection
    if (!c || c.width <= 1 || singleFrame(c, entry)) return pump()
    if (c.opening || inFlight >= maxInFlight) return
    if (c.streamLarge && entry.size >= LARGE_REQUEST) {
      if (c.gathering) return pump()
      c.gathering = true
    }
    if (c.scheduled) return
    // Only gather calls already made in this turn. Never wait for a timer.
    c.scheduled = true
    queueMicrotask(() => {
      c.scheduled = false
      if (c === connection) pump()
    })
  }

  async function check(entry) {
    try {
      await validateInput(validatePayload, entry.request, entry.context)
      if (pending.get(entry.context.id) !== entry) return
      entry.phase = "queued"
      schedule(entry)
    } catch (error) {
      finish(entry, error)
    }
  }

  function call(op, payload, options = {}) {
    return new Promise((resolve, reject) => {
      const { request, context, size, deadline, empty, packable } = prepare(op, payload, options, timeoutMs, snapshot)
      if (closed) throw new BridgeError("CLOSED", "Session closed.", context)
      if (reads && op !== lookup && !reads.has(op))
        throw new BridgeError("READ_ONLY", "Operation is not on this connection's read-only list.", context)
      if (pending.has(context.id)) throw new BridgeError("DUPLICATE_ID", "Request ID already active.", context)
      if (pending.size >= maxPending || bytes + size > maxPendingBytes)
        throw new BridgeError("QUEUE_FULL", "Session request or byte limit reached.", context)
      if (idle !== undefined) {
        clearTimeout(idle)
        idle = undefined
      }
      const checking = validatePayload && op !== lookup
      const entry = { request, context, size, resolve, reject, phase: checking ? "checking" : "queued",
        deadline, empty, packable, packed: false, group: undefined }
      pending.set(context.id, entry)
      bytes += size
      arm(entry.deadline)
      if (checking) check(entry)
      else schedule(entry)
    })
  }

  return {
    call,
    status: statusFor(call),
    groups: groupsFor(call, Math.min(maxInFlight, maxPending, 64)),
    get connected() { return !!connection && !connection.opening },
    ready() {
      if (closed) return Promise.reject(new BridgeError("CLOSED", "Session closed."))
      if (connection && !connection.opening) {
        if (!pending.size) pump()
        return Promise.resolve()
      }
      if (warming) return warming.promise
      const ready = Promise.withResolvers()
      warming = ready
      ready.deadline = performance.now() + timeoutMs
      ready.timer = setTimeout(() => {
        if (warming === ready) reset("TIMEOUT", "Session negotiation timed out before any operation was sent.")
      }, timeoutMs)
      if (!connection) open()
      return ready.promise
    },
    async close() {
      closed = true
      reset("CLOSED", "Session closed.")
    }
  }
}
