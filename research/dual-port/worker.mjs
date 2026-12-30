import {direct, wrapper, verify} from './benchmark-tools.mjs'
import {makeWave, rotate, trialOrder} from './benchmark-fixtures.mjs'
import {dual, stripedDirect, stripedSDK} from './ports.mjs'

export async function measure(sdk,host,{cycles,round,plan,tests},experiment) {
  const options = {idleMs:120000, maxInFlight:32, readOnly:['lab.echo','lab.change']}
  const connect = settings => experiment.connect(host, {...options, batch:false, ...settings})
  const build = {
    direct: () => dual(() => direct(host), host),
    alternating: () => stripedDirect(host),
    compact: () => stripedDirect(host, true),
    released: () => dual(() => wrapper(sdk.connect(host, options)), host),
    pair: settings => dual(() => wrapper(connect(settings)), host),
    striped: settings => stripedSDK(() => connect(settings))
  }
  const clients = {}
  for (const [name, {layout, ...settings}] of Object.entries(plan)) clients[name] = build[layout](settings)
  const modes = Object.keys(clients)
  let checked=0
  const rows=[]
  try {
    for(const client of Object.values(clients)) await client.ready()
    for(let i=0;i<=cycles;i++) {
      for(const test of rotate(tests,i+round)) {
        const id=test.split('-')[0], changed=test.endsWith('-change')
        const {requests}=makeWave({id,bytes:65536},round*(cycles+1)+i)
        if(changed) for(const q of requests) q.op='lab.change'
        const expected=changed?requests.map(q=>({...q,op:'lab.echo',payload:{text:q.payload.text.slice(1)+q.payload.text[0]}})):requests
        for(const mode of trialOrder(modes,round*cycles+i+tests.indexOf(test))) {
          const client=clients[mode]
          const before=mode==='bytes'?{...experiment.transfer}:null
          const start=performance.now()
          const pending=client.group(requests)
          const submit=performance.now()-start
          const responses=await pending
          const ms=performance.now()-start
          verify(responses,expected,host)
          checked+=responses.length
          const row={cycle:i,test,mode,ms,submit}
          if (before) {
            const delta=Object.fromEntries(Object.entries(experiment.transfer).map(([k,v])=>[k,v-before[k]]))
            const packed=id==='random'?64:0
            if (delta.sent!==64 || delta.received!==64 || delta.packedIn!==packed || delta.packedOut!==packed)
              throw Error('Mismatched payload counts '+JSON.stringify(delta))
            const length=packed?49152:65536
            if (delta.bytesIn!==64*(length+75) || delta.bytesOut!==64*(length+76+requests[0].op.length))
              throw Error('Wrong transfer size '+JSON.stringify(delta))
            row.transfer=delta
          }
          if(i) rows.push(row)
        }
      }
    }
    return {checked,rows,tests,modes}
  }finally {
    for(const client of Object.values(clients)) await client.close()
  }
}
