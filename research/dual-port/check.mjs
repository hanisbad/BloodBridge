// Exercise the synthetic read-only session on a throwaway CLI project without registration.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync,spawn} from 'node:child_process'
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {encodeFrame, decodeFrame} from '../../packages/client/index.js'
import {prepare} from './variants.mjs'
import {once} from 'node:events'
import {createRequire} from 'node:module'
const {ws:Socket}=createRequire(import.meta.url)('playwright-core/lib/utilsBundle')

const cli=fileURLToPath(new URL('../../dist/sdk/cli.mjs',import.meta.url))
const parent=realpathSync(tmpdir())
const temp=mkdtempSync(path.join(parent,'Bridge-lab-'))
const project=path.join(temp,'sample')
const host='org.example.lab'
const run=(cwd,cmd,args)=>execFileSync(cmd,args,{cwd,windowsHide:true,timeout:60000,encoding:'utf8'}).trim()
try {
  run(temp,process.execPath,[cli,'init','sample','--host',host])
  prepare(project)
  for(const cmd of ['check','lint','test']) console.log(run(project,'blood',[cmd]))
  run(project,process.execPath,[cli,'build'])
  const config=JSON.parse(readFileSync(path.join(project,'bloodbridge.json')))
  const caller='chrome-extension://'+config.chromiumId+'/'
  const req=(id,op,payload={})=>({v:1,id,op,payload,idempotency_key:'k_'+id})
  const binary=path.join(project,'dist/host.exe')
  const runHost=(requests,code,who=caller)=>{
    const result=spawnSync(binary,[who],{input:Buffer.concat(requests.map(q=>encodeFrame(q))),windowsHide:true,timeout:8000})
    if(result.error) throw result.error
    assert.equal(result.status,code,result.stderr.toString())
    const frames=[]
    for(let i=0;i<result.stdout.length;) {
      const end=i+4+result.stdout.readUInt32LE(i)
      frames.push(decodeFrame(result.stdout.subarray(i,end)))
      i=end
    }
    return frames
  }
  const ping = req('ping', 'ping')
  const [onceReply] = runHost([ping], 0)
  assert.equal(onceReply.data.host, host)
  const [session, pong] = runHost([req('hello','bridge.session'), ping], 0)
  assert.equal(session.data.session, 1)
  assert.deepEqual(pong, onceReply)
  assert.deepEqual(runHost([req('bad','bridge.session.unknown')], 2), [])
  for (const mode of ['text','string','bytes']) {
    const [error] = runHost([req('bad','bridge.session.' + mode,{extra:true})], 0)
    assert.equal(error.error.code, 'bad_payload')
  }
  console.log('PASS one-shot, ordinary session, unknown route and bad handshake payloads')
  const hello=req('1','bridge.session.socket')
  assert.deepEqual(runHost([hello],2,'chrome-extension://'+'a'.repeat(32)+'/'),[])
  assert.deepEqual(runHost([req('1','bridge.session.text'),['clip.save','x','k','unsafe']],2).length,1)
  const text='\ufeff'+'Ω🌏\\\n\" '.repeat(7000)
  for(const binaryMode of [false,true]){
    const op='bridge.session.'+(binaryMode?'base64':'text')
    const data=binaryMode?Buffer.from(text).toString('base64'):text
    const frames=runHost([req('1',op),['lab.echo','x','k',data]],0)
    assert.deepEqual(frames[1],['x','k',data])
  }
  const line=req('1','bridge.session.string')
  const strings=[text,'','"'.repeat(131072),'\\'.repeat(131072),...Array.from({length:65},(_,i)=>'x'.repeat(i)+'\\\\\n"\f\r\b\t🌏'.repeat(i))]
  const lineReplies=runHost([line,...strings.map(t=>'lab.echo x k '+t)],0)
  assert.deepEqual(lineReplies.slice(1),strings.map(t=>'x k '+t))
  assert.equal(runHost([line,'lab.echo x k \0'],2).length,1)
  console.log('PASS caller, native text, native escaping, Base64, rejected write')
  async function scenario(test,mode='socket',fragmented=false){
    const proc=spawn(binary,[caller],{windowsHide:true,timeout:13000})
    const ended=once(proc,'exit').then(([code])=>code)
    let ws
    try {
      proc.stdin.write(encodeFrame(req('1','bridge.session.'+mode)))
      const [hello]=await once(proc.stdout,'data')
      const {port,tickets}=decodeFrame(hello).data
      assert.equal(tickets.length,128)
      const url='ws://127.0.0.1:'+port+'/v1'
      if(test==='expired'){
        assert.equal(await ended,2)
        console.log('PASS expired ticket without connection')
        return
      }
      const origin=test==='origin'?'https://example.invalid':caller.slice(0,-1)
      ws=new Socket(url,{origin,perMessageDeflate:false,handshakeTimeout:3000})
      ws.on('error',()=>{})
      const closed=new Promise(resolve=>ws.once('close',resolve))
      if(test==='origin'){
        await assert.rejects(once(ws,'open'))
      } else {
        await once(ws,'open')
        const proof=test==='secret'?'x'.repeat(64):tickets.slice(0,64)
        if (fragmented) {
          ws.send(proof, {fin:false})
          ws.send(test === 'extra' ? '!' : '', {fin:true})
        } else ws.send(proof)
        if(test!=='secret' && test!=='extra'){
          const [answer]=await Promise.race([once(ws,'message'), closed.then(() => { throw Error('Closed before proof reply, fragmented=' + fragmented) })])
          assert.equal(answer.toString(),tickets.slice(64))
          if(test==='ok'){
            const again=new Socket(url,{origin,handshakeTimeout:1000})
            await assert.rejects(once(again,'open'))
            again.terminate()
            if(mode==='bytes'){
              for(const t of [text,'','a','AB==','YXJh\n','QUJD','aa==X','a\0b','YWJjZA==','YWJjZA','x'.repeat(131072)]){
                ws.send(Buffer.concat([Buffer.from([0]),Buffer.from('lab.echo x k '+t)]))
                const [data,isBinary]=await once(ws,'message')
                assert.ok(isBinary)
                assert.equal(data.subarray(1,5).toString(),'x k ')
                assert.equal(data[0]===1?data.subarray(5).toString('base64'):data.subarray(5).toString(),t)
              }
              for(const n of [1,2,10000,49152,98304]){
                const source=Buffer.alloc(n,175)
                ws.send(Buffer.concat([Buffer.from([1]),Buffer.from('lab.echo x k '),source]))
                const [data,isBinary]=await once(ws,'message')
                assert.ok(isBinary)
                assert.deepEqual(data,Buffer.concat([Buffer.from([1]),Buffer.from('x k '),source]))
              }
            } else for(const t of [text,'','x'.repeat(131072)]){
              ws.send('lab.echo x k '+t,{binary:mode==='binary'})
              const [data,isBinary]=await once(ws,'message')
              assert.equal(isBinary,mode==='binary')
              assert.equal(data.toString(),'x k '+t)
            }
            ws.close()
          }else{
            const invalid={write:'clip.save x k nope',id:'lab.echo x! k nope',size:'lab.echo x k '+'x'.repeat(131073)}
            if(mode==='bytes'){
              const body=test==='expanded'?Buffer.alloc(98305,10):test==='utf8'?Buffer.from([255]):Buffer.from('body')
              const prefix=test==='write'?'clip.save x k ':'lab.echo x k '
              ws.send(Buffer.concat([Buffer.from([test==='flag'?2:test==='expanded'?1:0]),Buffer.from(prefix),body]))
            } else ws.send(invalid[test])
          }
        }
      }
      await closed
      assert.equal(await ended,test==='ok'?0:2)
      console.log('PASS loopback',mode,test,fragmented?'fragmented proof':'')
    } finally {
      ws?.terminate()
      if(proc.exitCode===null) proc.kill()
      await ended
    }
  }
  for(const test of ['ok','origin','secret','write','id','size']) await scenario(test)
  await scenario('ok','binary')
  await scenario('ok','bytes',true)
  await scenario('extra','bytes',true)
  for (const test of ['ok','write','flag','expanded','utf8','expired']) await scenario(test,'bytes')
} finally {
  assert.equal(realpathSync(temp),temp)
  assert.equal(path.dirname(temp),parent)
  assert.ok(path.basename(temp).startsWith('Bridge-lab-'))
  rmSync(temp,{recursive:true,force:true,maxRetries:5})
}
