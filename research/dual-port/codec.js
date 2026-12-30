import {strictJSON, snapshotOf, validToken} from './session-core.mjs'

export const encoder = new TextEncoder()
export const bytesToText = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true})
export function toLab({op,id,idempotency_key:key,payload},lab) {
  const {text}=payload
  if (Object.keys(payload).length!==1 || typeof text!=="string" || text.length>131072)
    throw Error("Expected a single bounded string")
  return [op,id,key,lab==="base64"?encoder.encode(text).toBase64():text]
}

export function fromLab(frame,lab) {
  if (!Array.isArray(frame) || frame.length!==3 || !frame.every(item=>typeof item==="string"))
    throw Error("Bad text reply")
  const [id,key,body]=frame
  if (!validToken(id) || !validToken(key) || body.length>180000) throw Error("Bad reply fields")
  const text=lab==="base64"?bytesToText.decode(Uint8Array.fromBase64(body,{lastChunkHandling:"strict"})):body
  if (text.length>131072) throw Error("Oversize text")
  return {v:1,id,ok:true,receipt:{key},replayed:false,data:{text},error:{code:"",message:""}}
}

// Bound both native escaped JSON and websocket UTF-8. Reserve at most three
// bytes per unit for strings without controls that need a six-byte escape.
export function boundedText(payload,wire) {
  const field=Object.getOwnPropertyDescriptor(payload,"text")
  if(!field?.enumerable || typeof field.value!=="string" || Reflect.ownKeys(payload).length!==1)
    throw Error("Expected one text field")
  strictJSON("",payload)
  const text=field.value
  if (!text.isWellFormed() || text.length>131072) throw Error("Bad text")
  // Every socket frame is encoded before send. An owned JS string is
  // immutable. Avoid allocating and re-encoding a second copy for sizing.
  if (text.length>43690 && /[\u0800-\uffff]/.test(text) && encoder.encode(text).length>131072)
    throw Error("Oversize text")
  if (text.length>65536 && /[\x80-\uffff]/.test(text) && encoder.encode(text).length>131072)
    throw Error("Oversize text")
  if (!["binary","bytes","socket","reverse"].includes(wire) && /[\x00-\x07\x0b\x0e-\x1f]/.test(text)) {
    if(wire==="string" || wire==="split") throw Error("Unsupported native JSON escape")
    return snapshotOf(payload)
  }
  return {value:{text},size:11+3*text.length,packable:false}
}

export function parseLine(frame) {
  if (typeof frame!=="string" || frame.length>131202) throw Error("Wrong frame type or size")
  const a=frame.indexOf(" "), b=frame.indexOf(" ",a+1)
  if (a<=0 || b<=a+1) throw Error("Incomplete frame")
  return [frame.slice(0,a),frame.slice(a+1,b),frame.slice(b+1)]
}
