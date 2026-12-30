import {session} from './session-core.mjs'
import {boundedText, fromLab, parseLine, toLab} from './codec.js'
import {openLocal, postLocal} from './socket.js'
export {transfer} from './socket.js'

const routes = {
  text: ['array', 'array'],
  base64: ['array', 'array'],
  string: ['line', 'line'],
  split: ['line', 'socket'],
  reverse: ['socket', 'line'],
  socket: ['socket', 'socket'],
  binary: ['socket', 'socket'],
  bytes: ['socket', 'socket']
}

function adapter(lab, [outgoing, incoming]) {
  return (port, {ready, receive, fail, retrySetup}) => {
    let socket, active = false
    const lost = cause => fail('TRANSPORT', 'Local session failed', cause)
    const deliver = fields => receive(fromLab(fields, lab))
    return {
      start(data) {
        const activate = () => {
          active = true
          ready(data)
        }
        if (outgoing !== 'socket' && incoming !== 'socket') return activate()
        try {
          socket = openLocal(data, lab, activate, deliver, lost, retrySetup)
        } catch (error) { lost(error) }
      },
      receive(frame) {
        if (!active || incoming === 'socket') return lost(Error('Unexpected native reply'))
        try {
          deliver(incoming === 'line' ? parseLine(frame) : frame)
        } catch (cause) { fail('INVALID_RESPONSE', 'Invalid native reply', cause) }
      },
      post(frame) {
        if (outgoing === 'socket') return postLocal(socket, frame, lab)
        const fields = toLab(frame, lab)
        port.postMessage(outgoing === 'line' ? fields.join(' ') : fields)
      },
      close() {
        if (!socket) return
        socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null
        socket.close()
      }
    }
  }
}

export function connect(host, {lab, fast, readOnly, ...options}) {
  if (!readOnly?.length || !readOnly.every(op => op === 'lab.echo' || op === 'lab.change'))
    throw new TypeError('Expected read-only lab operations')
  // Eight large frames keep about 384 KiB of packed 64 KiB text in flight
  // per socket. The caller can still lower the limit through maxInFlight.
  const transport = {largeWindow: lab === 'bytes' ? 8 : 32}
  if (fast) transport.snapshot = payload => boundedText(payload, lab)
  if (lab !== 'plain') {
    if (!Object.hasOwn(routes, lab)) throw new TypeError('Unknown transport ' + lab)
    transport.op = 'bridge.session.' + lab
    transport.attach = adapter(lab, routes[lab])
  }
  return session(host, {...options, readOnly, batch:false}, transport)
}
