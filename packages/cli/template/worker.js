import { connect } from "./client.js"
import { openJournal } from "./recovery.js"
import host from "./host.js"

const api = globalThis.browser ?? globalThis.chrome
const desktop = connect(host)
const slot = "toolbar"

// One journal slot is shared across tabs. A tab-specific badge would mask recovery updates.
async function showOutcome(journal, action, state) {
  const current = state === "unconfirmed"
    ? (await journal.read(slot))?.key === action.key
    : await journal.clear(slot, action.key)
  if (!current) return
  const text = { recorded_success: "OK", recorded_failure: "!", unconfirmed: "?" }
  await api.action.setBadgeText({ text: text[state] })
}

async function checkPrevious(journal, action) {
  const state = await desktop.status(action.operation, action.key)
  await showOutcome(journal, action, state)
  console.info("Previous save", action.key, state)
  return state
}

export async function recover() {
  const journal = await openJournal(host)
  try {
    const action = await journal.read(slot)
    if (action) return await checkPrevious(journal, action)
  } finally {
    journal.close()
  }
}

export async function saveTitle(tab) {
  let journal, action
  try {
    // Only the user action opens a new save. A pending one gets a status check.
    await desktop.ready()
    journal = await openJournal(host)
    action = await journal.reserve(slot, "clip.save")
    if (!action.fresh) return await checkPrevious(journal, action)
    const payload = { title: tab.title || "Untitled" }
    const result = await desktop.call(action.operation, payload, { idempotencyKey: action.key })
    await showOutcome(journal, action, "recorded_success")
    return result
  } catch (error) {
    console.error(error.code, error.message, action?.key)
    if (!action) await api.action.setBadgeText({ text: "!" })
    else {
      const uncertain = !action.fresh || error.ambiguous !== false
      await showOutcome(journal, action, uncertain ? "unconfirmed" : "recorded_failure")
    }
  } finally {
    journal?.close()
  }
}

api.action.onClicked.addListener(saveTitle)
api.runtime.onStartup.addListener(() => recover().catch(error => console.error(error.message)))
