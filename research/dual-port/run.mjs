import {runBenchmark} from '../../tests/kit.mjs'
import {runLab} from './harness.mjs'
import {suitePlan} from './suites.mjs'
import {prepare} from './variants.mjs'
import {readFileSync,writeFileSync,readdirSync} from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {parseArgs} from 'node:util'

const {values:opts}=parseArgs({options:{browsers:{type:'string',default:'chrome'},rounds:{type:'string',default:'1'},
  cycles:{type:'string',default:'8'},suite:{type:'string',default:'screen'}}})
const plan = suitePlan(opts.suite)
const settings={names:opts.browsers.split(','),rounds:+opts.rounds,cycles:+opts.cycles,suite:opts.suite,networkInspection:!process.env.PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK}
const started=Date.now()
try {
  const info=await runBenchmark(settings,{prepare:project=>prepare(project,settings.suite==='profile')},async context => {
    const {name, round, binary} = context
    const {result, data, scriptHash} = await runLab(context, 'worker.mjs', {...settings, ...plan, round})
    if(settings.suite==='profile') {
      const files=readdirSync(data).filter(f=>f.startsWith('timing-'))
      result.timing=files.map(f=>readFileSync(path.join(data,f),'utf8').trim().split('\n').map(r=>r.split(',').map(Number)))
      for(const host of result.timing){
        const average=host[0].slice(2).map((_,i)=>Math.round(host.reduce((n,row)=>n+1e6*row[2+i]/row[1],0)/(host.length*32)))
        console.log('Host mean us: read, decode, handler, reply, format, send',...average)
      }
    }
    assert.equal(result.checked,result.modes.length*result.tests.length*(settings.cycles+1)*64)
    assert.equal(result.rows.length,result.modes.length*result.tests.length*settings.cycles)
    for(const test of result.tests){
      const rows=result.rows.filter(r=>r.test===test)
      const times=mode=>rows.filter(r=>r.mode===mode).map(r=>r.ms)
      const direct=times('native')
      const report=result.modes.map(mode=>{
        const ms=times(mode)
        assert.equal(ms.length,settings.cycles)
        return mode+' '+Math.round(64000*ms.length/ms.reduce((s,t)=>s+t))+'/s ('+ms.filter((t,i)=>t<direct[i]).length+')'
      })
      console.log(name,test,...report)
    }
    console.log('Verified',result.checked,'full replies')
    return {name,round,scriptHash,product:binary.product,...result}
  })
  const file=path.join(import.meta.dirname,opts.suite+'-'+started+'.json')
  writeFileSync(file,JSON.stringify(info,null,2)+'\n',{flag:'wx'})
  console.log('Saved',file)
} catch (e) {
  console.error(e.stack,e.stderr?.toString()?.slice(0,4000),e.stdout?.toString()?.slice(0,2000))
  process.exitCode=1
}
