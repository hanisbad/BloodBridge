import {verify,message} from './benchmark-tools.mjs'

export function dual(build,host) {
  const ports = [build(),build()]
  return {
    async ready() {
      for (const port of ports) {
        if (port.ready) await port.ready()
        else {
          const hello=[message('bridge.session')]
          verify(await port.group(hello),hello,host)
        }
      }
    },
    async group(requests) {
      if(ports.some(p=>p.connected===false)) throw Error('Idle disconnect')
      const [left,right]=await Promise.all([ports[0].group(requests.slice(0,32)),ports[1].group(requests.slice(32))])
      return left.concat(right)
    },
    close() {return Promise.all(ports.map(p=>p.close()))}
  }
}

// Keep the same requests on each port. Vary only when the two sides are posted.
export function stripedDirect(host, compact=false) {
  const ports=[]
  let pending
  return {
    async ready() {
      const runtime=chrome.runtime
      for(let i=0;i<2;i++){
        const port=runtime.connectNative(host)
        ports.push(port)
        port.onMessage.addListener(data=>{
          if (!pending || pending.rows[i].length>=pending.goal) throw Error("Unsolicited reply")
          if (compact && pending.goal!==1) {
            const a=data.indexOf(" "), b=data.indexOf(" ",a+1)
            if(a<1 || b<=a+1) throw Error("Bad text reply")
            data={v:1,id:data.slice(0,a),receipt:{key:data.slice(a+1,b)},ok:true,replayed:false,
              data:{text:data.slice(b+1)},error:{code:"",message:""}}
          }
          pending.rows[i].push(data)
          if(--pending.count===0){
            const done=pending
            pending=undefined
            done.resolve(done.rows[0].concat(done.rows[1]))
          }
        })
        port.onDisconnect.addListener(()=>pending?.reject(Error(runtime.lastError?.message??'disconnected')))
      }
      const op=compact?"bridge.session.string":"bridge.session"
      const hello=[message(op),message(op)]
      verify(await this.group(hello),hello,host)
    },
    group(requests) {
      if(pending) throw Error("Overlapping calls")
      const n=requests.length/2
      pending={...Promise.withResolvers(),rows:[[],[]],count:requests.length,goal:n}
      if (compact && n>1) {
        for(let i=0;i<n;i++) for(let j=0;j<2;j++){
          const q=requests[i+j*n]
          ports[j].postMessage(q.op+" "+q.id+" "+q.idempotency_key+" "+q.payload.text)
        }
      } else for(let i=0;i<n;i++){
        ports[0].postMessage(requests[i])
        ports[1].postMessage(requests[i+n])
      }
      return pending.promise
    },
    close(){for(const port of ports) port.disconnect()}
  }
}

export function stripedSDK(build) {
  const ports=[build(),build()]
  return {
    ready:()=>Promise.all(ports.map(p=>p.ready())),
    group(requests){
      const results=[]
      const n=requests.length/2
      for(let i=0;i<n;i++) {
        for(let j=0;j<2;j++) {
          const k=i+j*n, q=requests[k]
          results[k]=ports[j].call(q.op,q.payload,{id:q.id,idempotencyKey:q.idempotency_key})
        }
      }
      return Promise.all(results)
    },
    close:()=>Promise.all(ports.map(p=>p.close()))
  }
}
