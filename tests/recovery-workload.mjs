import { openJournal } from './recovery.js'
import { recover, saveTitle } from './starter.js'

const slot = 'toolbar'
function check(ok, message) {
  if (!ok) throw Error(message)
}

export async function measure(sdk, host, { op, title, priorKey }) {
  const journal = await openJournal(host)
  const desktop = sdk.connect(host)
  try {
    if (!priorKey) {
      const other = await openJournal(host)
      try {
        const actions = await Promise.all([journal.reserve(slot, op), other.reserve(slot, op)])
        check(actions[0].key === actions[1].key && actions[0].fresh !== actions[1].fresh,
          'Concurrent reservations did not agree on a single owner')
        const key = actions[0].key
        const pending = await journal.read(slot)
        check(pending.key === key && pending.operation === op && Object.keys(pending).length === 2,
          'A pending action must store only the key and operation')
        const error = await desktop.call(op, { title }, { id:'lost', idempotencyKey:key }).catch(e => e)
        check(error.code === 'TRANSPORT' && error.ambiguous, 'Controlled exit did not interrupt the save')
        return { key }
      } finally { other.close() }
    }

    const pending = await journal.read(slot)
    check(pending?.key === priorKey && pending.operation === op, 'Pending save lost across restart')
    check(await recover() === 'recorded_success', 'Starter did not find the saved receipt')
    check(!await journal.read(slot), 'Confirmed save stayed pending')
    // A tab-specific error must not hide a later recovery outcome.
    const api = globalThis.browser ?? globalThis.chrome
    const [tab] = await api.tabs.query({active:true})
    const badge = () => api.action.getBadgeText({tabId:tab.id})
    check(await badge() === 'OK', 'Confirmed save was not shown')
    await saveTitle({id:tab.id, title:'x'.repeat(8193)})
    check(await badge() === '!', 'Rejected save was not shown')
    const next = await journal.reserve(slot, op)
    check(next.fresh && next.key !== priorKey, 'New action reused the previous key')
    check(!await journal.clear(slot, priorKey), 'A late acknowledgement removed a newer action')
    check(await saveTitle({id:tab.id, title:'Do not write this'}) === 'unconfirmed', 'Unexpected automatic retry')
    check(await badge() === '?', 'Old failure badge masked an unconfirmed save')
    check((await journal.read(slot))?.key === next.key, 'Unconfirmed action silently cleared')
    check(await journal.clear(slot, next.key), 'Unable to clear a resolved action')
    return { key:priorKey, recovered:true }
  } finally {
    journal.close()
    await desktop.close()
  }
}
