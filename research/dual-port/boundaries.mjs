import {prepare} from './variants.mjs'
import {runLab} from './harness.mjs'
import {runBenchmark} from '../../tests/kit.mjs'
import assert from 'node:assert/strict'

const info = await runBenchmark({names:['chrome'], rounds:1}, {prepare:project=>prepare(project)}, async context => {
  const {name, binary} = context
  const {result} = await runLab(context, 'boundaries-worker.mjs', {})
  assert.equal(result.attempts, 2)
  assert.equal(result.checked, 34)
  assert.equal(result.rejections,7)
  return {name,version:binary.product,...result}
})
console.log('PASS',JSON.stringify(info.runs))
