// Runs inside the temporary extension against a disposable fault-injection host.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
function check(condition, detail) {
  if (!condition) throw Error(detail)
}

async function mixedBatch(session, op, files) {
  const requests = Array.from({length:257}, (_, i) => {
    const options = {id:'mixed_' + i}
    if (i % 3 === 0) return { op, payload:{ title:'Item ' + i }, options }
    return { op:i === 1 ? 'unknown' : 'ping', payload:{}, options }
  })
  let next = 0
  for await (const {start, results, stop} of session.groups(requests)) {
    check(!stop && start === next && results.length === Math.min(32, requests.length-start), 'Bad wave bounds')
    for (const result of results) {
      const {op:operation, payload, options} = requests[next++]
      if (operation === 'unknown') {
        check(result.status === 'rejected' && result.reason.code === 'unknown_op', 'Lost expected failure')
        continue
      }
      const r = result.value
      check(result.status === 'fulfilled' && r.id === options.id && !r.replayed, 'Wrong result for ' + options.id)
      if (operation === op) files.push({key:options.id, title:payload.title, path:r.data.path})
    }
  }
  check(next === requests.length, 'Ended the batch too early')
}

async function deadlines(sdk, host, op, expect, files) {
  for (const hook of ['validatePayload','validateData']) {
    const sent = hook === 'validateData'
    const client = sdk.createClient(host, {
      timeoutMs:450,
      [hook]:async () => { await wait(680); return true }
    })
    const title = 'Deadline ' + hook
    const id = sent ? 'after_send' : 'before_send'
    const started = performance.now()
    await expect(client.call(op,{title},{id}), 'TIMEOUT', sent, id)
    const elapsed = performance.now() - started
    check(elapsed >= 449 && elapsed < 680, 'Deadline ran for ' + elapsed + ' ms')
    // Wait until even an uncancelled hook would have resumed.
    await wait(300)
    const status = await sdk.createClient(host).status(op, id)
    check(status === (sent ? 'recorded_success' : 'unconfirmed'), 'Wrong deadline outcome')
    if (sent) files.push({key:id, title})
  }
}

export async function measure(sdk, host, { op, count }) {
  const session = sdk.connect(host, { timeoutMs:10000 })
  async function expect(promise, code, ambiguous, id) {
    try { await promise }
    catch (e) {
      check(e instanceof sdk.BridgeError && e.code === code && e.ambiguous === ambiguous && e.id === id,
        'Expected ' + code + ' for ' + id + ', got ' + e.code + ' (ambiguous=' + e.ambiguous + ') ' + e.message)
      return
    }
    throw Error('Unexpected success for ' + id)
  }
  async function ping(id) {
    const r = await session.call('ping', {}, {id})
    check(r.id === id && r.data.host === host && session.connected, 'Bad ping ' + id)
  }
  const files = []
  try {
    check(!session.connected, 'Connected before first use')
    await Promise.all([session.ready(),session.ready()])
    check(session.connected, 'Negotiation did not complete')
    await ping('first')
    const start = performance.now()
    while (session.connected && performance.now() - start < 25000) await wait(100)
    const idleElapsed = performance.now() - start
    check(!session.connected && idleElapsed >= 14750, 'Unexpected idle lifetime ' + idleElapsed)
    await ping('again')
    // The host changes the envelope, field name and content. An extension
    // that simply echoes the original request cannot satisfy this check.
    for (const [i,unit] of ['A', '🩸', '演🌏"\\\n'].entries()) {
      const id = 'transform_' + i
      const text = 'start' + unit.repeat(Math.ceil(70000 / new TextEncoder().encode(unit).length)) + 'end'
      const reply = await session.call('lab.transform', {text}, {id})
      check(reply.id === id && reply.receipt.key === id && reply.data.title === id+':'+text+'!',
        'Incorrect response to '+id)
    }
    const saves = Array.from({ length:16 }, (_,i) => {
      const id = 'req_' + i
      const key = 'clip_' + i
      const title = 'Native message ' + i + ' Ω'
      return session.call(op, {title}, {id, idempotencyKey:key}).then(r => {
        check(r.id === id && r.receipt.key === key && !r.replayed, 'Bad save ' + id)
        files.push({key, title, path:r.data.path})
      })
    })
    await expect(session.call(op, {title:'duplicate'}, {id:'req_0'}), 'DUPLICATE_ID', false, 'req_0')
    await Promise.all(saves)
    const [prior] = await Promise.all([
      session.call(op,{title:'Native message 0 Ω'},{id:'original',idempotencyKey:'clip_0'}),
      expect(session.call(op,{title:'different'},{id:'conflict',idempotencyKey:'clip_0'}),'key_conflict',false,'conflict'),
      expect(session.call('missing', {}, {id:'unknown'}),'unknown_op',false,'unknown'),
      ping('mixed')
    ])
    check(prior.replayed && prior.data.path === files.find(f=>f.key==='clip_0').path,'Mixed replay failed')
    check(session.connected, 'Host error closed the port')
    // Exercise exact group packing with non-ASCII data and characters that
    // JSON serializers may escape differently. One byte more needs a split.
    for (const extra of [0,1]) {
      const pair = ['group_left','group_right'].map(id => ({
        v:1, id, op:'missing', idempotency_key:id, payload:{x:'<\u2028\u2029Ω🩸"\\'}
      }))
      const remaining = 256*1024 - new TextEncoder().encode(JSON.stringify(pair)).length
      // Keep both inputs below the single-frame threshold, with distinct
      // numeric sequences so the compact codec cannot shrink this case.
      const pad = Array.from({length:65536}, (_, i) => i.toString(16).padStart(4,'0')).join('')
      const middle = 128*1024 - 1 - new TextEncoder().encode(JSON.stringify(pair[0])).length
      pair[0].payload.x += pad.slice(0,middle)
      pair[1].payload.x += pad.slice(middle,remaining+extra)
      await Promise.all(pair.map(q => expect(session.call(q.op,q.payload,{id:q.id}), 'unknown_op', false, q.id)))
      check(session.connected,'Near-limit group closed the port')
    }
    const boundary = {v:1, id:'limit', op:'missing', idempotency_key:'limit', payload:{x:''}}
    const x = 'x'.repeat(4 * 1024 * 1024 - JSON.stringify(boundary).length)
    await expect(session.call('missing', {x}, {id:'limit'}), 'unknown_op', false, 'limit')
    await expect(session.call('missing', {x:x+'x'}, {id:'limit'}), 'TOO_LARGE', false, 'limit')
    check(session.connected, 'Boundary request closed the port')
    await expect(session.call('ping', {}, {id:'silent', timeoutMs:250}), 'TIMEOUT', true, 'silent')
    check(!session.connected, 'Timed-out port was reused')
    await ping('after_timeout')
    for (const key of ['lost','broken']) {
      const title = 'Interrupted ' + key
      await expect(session.call(op, {title}, {id:key}), 'TRANSPORT', true, key)
      check(!session.connected, 'Disconnected port was reused')
      const state = await session.status(op, key)
      check(state === (key === 'lost' ? 'recorded_success' : 'unconfirmed'), 'Unexpected receipt status')
      check(await session.status('other.operation', key) === 'unconfirmed', 'Wrong operation found a receipt')
      const id = 'retry_' + key
      const retry = session.call(op, {title}, {id, idempotencyKey:key})
      if (key === 'lost') {
        const r = await retry
        check(r.replayed && r.receipt.key === key, 'Lost receipt was not replayed')
        files.push({key, title, path:r.data.path})
      } else {
        await expect(retry, 'pending', true, id)
        files.push({key, title, pending:true})
      }
      await ping('after_' + key)
    }
    // The first operation was persisted. The host exits before it can send
    // this group or execute the second operation. Both outcomes are unknown
    // to the browser. The fixture also checks the exact set of files on disk.
    const key = 'group_lost'
    const title = 'Interrupted in group'
    await Promise.all([
      expect(session.call(op,{title},{id:key}),'TRANSPORT',true,key),
      expect(session.call(op,{title:'Must not run'},{id:'never_started'}),'TRANSPORT',true,'never_started')
    ])
    check(!session.connected,'Interrupted group kept a dead port')
    const replay = await session.call(op,{title},{id:'retry_group',idempotencyKey:key})
    check(replay.replayed && replay.receipt.key === key,'Could not recover grouped write')
    files.push({key,title,path:replay.data.path})
    // Repeatedly fill the port without sending an unbounded number of requests.
    for (let i = 0; i < count; i += 32)
      await Promise.all(Array.from({length:32}, (_,j) => ping('stress_' + (i+j))))
    await mixedBatch(session, op, files)
    await deadlines(sdk, host, op, expect, files)
    await session.close()
    check(!session.connected, 'Session stayed open')
    await expect(session.call('ping', {}, {id:'closed'}), 'CLOSED', false, 'closed')
    return {files, count, idleElapsed}
  } finally { await session.close() }
}
