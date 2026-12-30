import {verify} from './benchmark-tools.mjs'

async function rejected(promise,code) {
  try { await promise }
  catch(e){
    if (e.code===code && e.ambiguous===false) return
    throw e
  }
  throw Error('Expected '+code)
}

// Cancel one real upgrade before onopen. A fresh native session must carry the
// queued call exactly once. This runs outside the timed throughput workers.
async function interruptedUpgrade(host, experiment) {
  const BrowserSocket = globalThis.WebSocket
  let attempts = 0
  const client = experiment.connect(host, {readOnly:['lab.echo'], lab:'bytes', fast:true})
  globalThis.WebSocket = class extends BrowserSocket {
    constructor(url) {
      super(url)
      if (++attempts === 1) this.close()
    }
  }
  try {
    const reply = await client.call('lab.echo', {text:'after interruption'})
    if (attempts !== 2 || reply.data.text !== 'after interruption') throw Error('Unexpected recovery')
    return attempts
  } finally {
    globalThis.WebSocket = BrowserSocket
    await client.close()
  }
}

export async function measure(sdk,host,settings,experiment) {
  const client=experiment.connect(host,{readOnly:['lab.echo'],lab:'bytes',fast:true,batch:false,maxInFlight:4})
  const cases=[
    '', ' ', 'a', 'AB==', 'AAB=', 'AA==', 'AAA=', ' \t ', 'a b c d', 'YWJj\n', 'QUJD    ', 'QU  JD  ', 'AA==    ', 'AA==\t\t\n ', 'QUJD', 'YWJjZA==', 'YWJjZA',
    'YWE=\t   ', 'AB CD==\n', 'YWJjZA-_', 'AAAA====', 'YWJj▴abc', '====', 'foo?', 'z'.repeat(131072),
    '\0'.repeat(131072), '\ufeff🌏\0 \n', '🌏'.repeat(32768), 'Ω'.repeat(65536),
    'x'.repeat(131068)+'====','\0\x01', '"\\\n'.repeat(42000)
  ]
  const calls=cases.map((text,i)=>({v:1,op:'lab.echo',id:'n'+i,idempotency_key:'different_'+i,payload:{text}}))
  const send=q=>client.call(q.op,q.payload,{id:q.id,idempotencyKey:q.idempotency_key})
  try {
    await client.ready()
    await rejected(client.call('clip.save',{text:'no'}),'READ_ONLY')
    await rejected(client.call('lab.echo',{text:'x'.repeat(131073)}),'INVALID_REQUEST')
    await rejected(client.call('lab.echo',{text:'🌏'.repeat(32769)}),'INVALID_REQUEST')
    await rejected(client.call('lab.echo',{text:'\ud800'}),'INVALID_REQUEST')
    await rejected(client.call('lab.echo',{text:'a',extra:1}),'INVALID_REQUEST')
    let ran=false
    await rejected(client.call('lab.echo',{get text(){ ran=true; return 'bad' }}),'INVALID_REQUEST')
    if(ran) throw Error('Invoked getter')
    const pending=calls.map(send)
    await rejected(send(calls[0]),'DUPLICATE_ID')
    const replies=await Promise.all(pending)
    verify(replies,calls,host)
    const value={text:'before'}
    const promise=client.call('lab.echo',value)
    value.text='after'
    const response=await promise
    if (response.data.text!=='before') throw Error('Snapshot lost')
    const attempts = await interruptedUpgrade(host, experiment)
    if (experiment.transfer.sent!==calls.length+2 || experiment.transfer.received!==calls.length+2)
      throw Error('Unexpected frames')
    return {attempts,checked:calls.length+2,rejections:7,transfer:experiment.transfer}
  }finally{
    await client.close()
  }
}
