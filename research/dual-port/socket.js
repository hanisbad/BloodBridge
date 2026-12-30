import {bytesToText, encoder, parseLine, toLab} from './codec.js'

// Only the native channel bootstraps a session. The socket carries no
// application data until both sides have proved possession of their ticket.
export const transfer={sent:0,received:0,packedOut:0,packedIn:0,bytesOut:0,bytesIn:0}
function sendData(socket,bytes) {
  transfer.sent++
  transfer.bytesOut+=bytes.byteLength
  socket.send(bytes)
}

export function openLocal({port, tickets}, lab, ready, receive, fail, retrySetup) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof tickets !== 'string' || !/^[0-9a-f]{128}$/.test(tickets))
    throw Error('Missing endpoint')
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1')
  ws.binaryType = 'arraybuffer'
  let phase = 'upgrade'
  const disconnected = reason => {
    const error = Error('Loopback ' + phase + ' ' + reason)
    if (phase === 'upgrade') retrySetup(error)
    else fail(error)
  }
  ws.onclose = event => disconnected('closed (' + (event?.code ?? 'unknown') + ')')
  ws.onerror = () => disconnected('failed')
  ws.onopen = () => {
    phase = 'proof'
    try { ws.send(tickets.slice(0, 64)) } catch (error) { fail(error) }
  }
  ws.onmessage = ({data}) => {
    if (data !== tickets.slice(64)) return fail(Error('Wrong endpoint proof'))
    phase = 'transfer'
    ws.onmessage = ({data}) => {
      try {
        if (lab === 'reverse') throw Error('Unexpected reply')
        if (lab === 'bytes') receive(decodePacket(data))
        else receive(parseLine(lab === 'socket' ? data : bytesToText.decode(data)))
      } catch (error) { fail(error) }
    }
    ready()
  }
  return ws
}

function decodePacket(data) {
  const bytes = new Uint8Array(data)
  transfer.received++
  transfer.bytesIn += bytes.length
  if (bytes.length > 131203 || bytes.length < 5 || bytes[0] > 1) throw Error('Invalid binary packet')
  const a = bytes.indexOf(32, 1), b = bytes.indexOf(32, a + 1)
  if (a < 2 || a > 65 || b < a + 2 || b > a + 65) throw Error('Invalid metadata')
  const id = bytesToText.decode(bytes.subarray(1, a)), key = bytesToText.decode(bytes.subarray(a + 1, b))
  const body = bytes.subarray(b + 1)
  if (bytes[0]) transfer.packedIn++
  return [id, key, bytes[0] ? body.toBase64() : bytesToText.decode(body)]
}

const work=new Uint8Array(131072+196)
export function postLocal(socket, frame, lab) {
  if (socket.readyState!==WebSocket.OPEN) throw Error("Socket closed")
  const [op,id,key,text]=toLab(frame)
  const prefix=op+" "+id+" "+key+" "
  if(lab==="socket") return socket.send(prefix+text)
  const flag=lab==="bytes"?1:0
  const offset=flag+encoder.encodeInto(prefix,work.subarray(flag)).written
  if (flag) {
    work[0]=0
    if (text.length%4===0 && /^[a-zA-Z0-9+/]/.test(text)) {
      try {
        const {read,written}=work.subarray(offset).setFromBase64(text,{lastChunkHandling:"strict"})
        // Strict decoding still ignores whitespace. Only pack a full canonical quartet count.
        if (read === text.length && Math.ceil(written / 3) * 4 === read) {
          work[0]=1
          transfer.packedOut++
          return sendData(socket,work.subarray(0,offset+written))
        }
      } catch (error) {
        if(!(error instanceof SyntaxError)) throw error
      }
    }
  }
  const {read,written}=encoder.encodeInto(text,work.subarray(offset))
  if (read!==text.length || written>131072) throw Error("Oversize message")
  sendData(socket,work.subarray(0,offset+written))
}
