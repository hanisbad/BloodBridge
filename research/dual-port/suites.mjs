// Property order sets each mode's position in the balanced trial rotation.
const pair = lab => ({layout:'pair', lab})
const striped = (lab, maxInFlight=32, fast=true) => ({layout:'striped', lab, maxInFlight, fast})
const native = {layout:'direct'}
const controls = {native, directStripe:{layout:'alternating'}}
const plain = pair('plain')
const fast = striped('plain')
const string = striped('string')
const binary = striped('binary')
const socket = striped('socket')
const split = striped('split')
const bytes = striped('bytes')

const suites = {
  confirm: {...controls, directString:{layout:'compact'}, released:{layout:'released'}, string, split, binary, bytes},
  hybrid: {...controls, fast, string, binary, bytes, split, reverse:striped('reverse')},
  tune: {...controls, fast, string, binary, binary16:striped('binary',16), binary8:striped('binary',8), socket},
  profile: {native, binary},
  native: {...controls, fast, text:striped('text'), string, string16:striped('string',16),
    string8:striped('string',8), string4:striped('string',4)},
  stride: {...controls, plain, stripe:striped('plain',32,false), fast, short:striped('plain',8), socket, binary},
  screen: {native, plain, text:pair('text'), base64:pair('base64')},
  socket: {native, plain, socket:pair('socket'), binary:pair('binary')}
}

export function suitePlan(name) {
  if (!Object.hasOwn(suites, name)) throw Error('Unknown suite ' + name)
  const tests = ['random', 'records']
  if (name === 'confirm' || name === 'profile') tests.push('random-change', 'records-change')
  return { plan: suites[name], tests }
}
