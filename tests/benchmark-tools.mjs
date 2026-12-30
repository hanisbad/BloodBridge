// Same packaged executable and extension for every path. The direct control
// uses one listener and one promise for an entire group, without SDK validation.
export function direct(host, pack) {
  const api = (globalThis.browser ?? globalThis.chrome).runtime
  let port, current, failed
  return {
    group(requests, frames) {
      if (failed) throw failed
      if (!port) {
        port = api.connectNative(host)
        port.onMessage.addListener(frame => {
          if (!current) throw Error('Unsolicited native response')
          if (Array.isArray(frame)) current.replies.push(...frame)
          else current.replies.push(frame)
          if (current.replies.length >= current.size) {
            const done = current
            current = null
            done.resolve(done.replies)
          }
        })
        port.onDisconnect.addListener(() => {
          failed = Error(api.lastError?.message ?? port.error?.message ?? 'Disconnected')
          current?.reject(failed)
        })
      }
      if (current) throw Error('Overlapping control groups')
      const {promise, resolve, reject} = Promise.withResolvers()
      current = {size:requests.length, replies:[], resolve, reject}
      const messages = frames ?? (pack && requests.length > 1 ? [requests] : requests)
      for (const message of messages) port.postMessage(message)
      return promise
    },
    close() { port?.disconnect() }
  }
}

export function wrapper(client) {
  const send = q => client.call(q.op, q.payload, {id:q.id, idempotencyKey:q.idempotency_key})
  return {
    group: requests => Promise.all(requests.map(send)),
    ready: () => client.ready(),
    close: () => client.close(),
    get connected() { return client.connected }
  }
}

export function message(op, payload = {}) {
  const id = crypto.randomUUID()
  return {v:1, id, op, payload, idempotency_key:id}
}

function matches(request, data, host) {
  if (request.op === 'clip.save') return typeof data.path === 'string' && data.path.length > 0
  if (request.op === 'lab.echo') {
    const { text, meta } = request.payload
    return data.text === text && JSON.stringify(data.meta) === JSON.stringify(meta) &&
      Object.keys(data).length === Object.keys(request.payload).length
  }
  return data.host === host
}

export function verify(replies, requests, host, replay = false) {
  if (requests.length !== replies.length) throw Error('Wrong number of replies')
  for (let i=0; i<requests.length; i++) {
    const q=requests[i], r=replies[i]
    if (r.v !== 1 || r.ok !== true || r.id !== q.id || r.receipt?.key !== q.idempotency_key ||
        r.replayed !== replay || !matches(q, r.data, host))
      throw Error('Unexpected response for ' + q.id)
  }
}

export function titleFor(index, size) {
  const prefix = 'BloodBridge Ω ' + index + ' '
  return prefix + 'x'.repeat(size - new TextEncoder().encode(prefix).length)
}
