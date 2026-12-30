import assert from 'node:assert/strict'
import test from 'node:test'
import {suitePlan} from './suites.mjs'

test('unknown suite names cannot silently select the socket experiment', () => {
  for (const name of ['confrim', '', 'constructor', '__proto__']) {
    assert.throws(() => suitePlan(name), /Unknown suite/)
  }
})

test('confirmation keeps the balanced trial order and changed replies', () => {
  const {plan, tests} = suitePlan('confirm')
  assert.deepEqual(Object.keys(plan), [
    'native', 'directStripe', 'directString', 'released', 'string', 'split', 'binary', 'bytes'
  ])
  assert.deepEqual(tests, ['random', 'records', 'random-change', 'records-change'])
})

test('the same mode label can use different port assignments across suites', () => {
  assert.equal(suitePlan('screen').plan.text.layout, 'pair')
  assert.equal(suitePlan('native').plan.text.layout, 'striped')
  assert.equal(suitePlan('socket').plan.binary.layout, 'pair')
  assert.equal(suitePlan('tune').plan.binary.layout, 'striped')
})
