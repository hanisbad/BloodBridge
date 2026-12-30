import { BridgeError, connect, createClient } from "./client.js"
import hosts from "./hosts.js"
import { contract } from "./contract.js"

const notes = connect(hosts.notes, contract)
const demo = createClient(hosts.demo, { ...contract, timeoutMs: 135000 })
const byId = id => document.getElementById(id)
const status = byId("status")
const retry = byId("retry")
const tabs = [...document.querySelectorAll('[role="tab"]')]
const pending = new Map()

// Opening the notes panel is a hint. A failed warm-up leaves the next action free to reconnect.
function warmNotes() {
  notes.ready().catch(error => console.debug("Notes unavailable", error.code))
}
warmNotes()

function feedback(message, state = "") {
  status.textContent = message
  status.dataset.state = state
}

function reset(form) {
  pending.delete(form)
  retry.hidden = true
  feedback("")
}

let savedIds = []
let currentId
function busy(active) {
  for (const control of document.querySelectorAll("button, textarea, input")) control.disabled = active
  byId("browse").disabled = active || pending.has(byId("notes"))
}

async function readNote(direction) {
  busy(true)
  feedback("Loading saved notes…")
  try {
    if (!direction) savedIds = (await notes.call("note.list", {})).data.ids
    const index = (Math.max(0, savedIds.indexOf(currentId)) + direction + savedIds.length) % (savedIds.length || 1)
    const id = savedIds[index]
    const text = id ? (await notes.call("note.get", { id })).data.text : "No saved notes yet."
    currentId = id
    byId("saved-text").textContent = text
    byId("navigation").hidden = savedIds.length < 2
    byId("position").textContent = (index + 1) + " of " + savedIds.length
    byId("compose").hidden = true
    byId("reader").hidden = false
    feedback("")
  } catch (error) {
    feedback(describe(error), "error")
  } finally {
    busy(false)
  }
}
byId("browse").onclick = () => readNote(0)
byId("previous").onclick = () => readNote(-1)
byId("next").onclick = () => readNote(1)
byId("back").onclick = () => {
  byId("reader").hidden = true
  byId("compose").hidden = false
  byId("note").focus()
  feedback("")
}

function selectTab(tab) {
  if (tab.getAttribute("aria-selected") === "true") return
  if (tab.getAttribute("aria-controls") === "notes") warmNotes()
  const previous = pending.get(byId(tab.getAttribute("aria-controls")))
  retry.hidden = !previous
  feedback(previous?.message ?? "", previous ? "error" : "")
  for (const item of tabs) {
    const active = item === tab
    item.setAttribute("aria-selected", String(active))
    item.tabIndex = active ? 0 : -1
    byId(item.getAttribute("aria-controls")).hidden = !active
  }
  tab.focus()
}

for (const [index, tab] of tabs.entries()) {
  tab.onclick = () => selectTab(tab)
  tab.onkeydown = event => {
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    selectTab(tabs[(next + tabs.length) % tabs.length])
  }
}

async function prepare(form) {
  switch (form.id) {
    case "notes": {
      const text = byId("note").value
      if (!text.trim()) throw new Error("Write a note before saving.")
      return { client: notes, op: "note.save", payload: { text } }
    }
    case "downloads": {
      const url = byId("url").value.trim()
      if (!/^https?:\/\//i.test(url)) throw new Error("Enter a direct HTTP or HTTPS link.")
      return { client: demo, op: "download.start", payload: { url } }
    }
    case "ai": {
      const prompt = byId("prompt").value
      if (!prompt.trim()) throw new Error("Write a prompt for Ollama first.")
      return { client: demo, op: "ai.complete", payload: { prompt } }
    }
    case "screenshots": {
      const api = globalThis.browser ?? globalThis.chrome
      const data = await api.tabs.captureVisibleTab({ format: "png" }).catch(() => null)
      const prefix = "data:image/png;base64,"
      if (!data?.startsWith(prefix))
        throw new Error("Open BloodBridge from the toolbar on a regular web page and try again.")
      return { client: demo, op: "screenshot.save", payload: { png: data.slice(prefix.length) } }
    }
  }
}

function describe(error, op) {
  if (!(error instanceof BridgeError)) return error.message
  if (error.code === "TOO_LARGE" && op === "screenshot.save")
    return "That PNG is too large to send. Make the browser window smaller and try again."
  if (error.code === "TRANSPORT")
    return "No reply from the desktop app. Check that the native host is installed and registered."
  return error.message
}

function result(op, data) {
  switch (op) {
    case "note.save": return "Note saved · " + data.id
    case "download.start": return "Download saved to " + data.path
    case "screenshot.save": return "Screenshot saved to " + data.path
    case "ai.complete": return data.text
  }
}

async function run(form, request) {
  busy(true)
  reset(form)
  feedback("Working… Keep this popup open.")
  try {
    request ??= await prepare(form)
    const { client, op, payload, idempotencyKey } = request
    const reply = await client.call(op, payload, { idempotencyKey })
    feedback(result(op, reply.data), "success")
    if (op === "note.save") {
      currentId = reply.data.id
      form.reset()
    }
  } catch (error) {
    feedback(describe(error, request?.op), "error")
    if (error.ambiguous && request && error.idempotencyKey) {
      pending.set(form, { ...request, idempotencyKey: error.idempotencyKey, message: status.textContent })
      retry.hidden = false
    }
  } finally {
    busy(false)
  }
}

for (const form of document.forms) {
  form.oninput = () => {
    reset(form)
    if (form.id === "notes") byId("browse").disabled = false
  }
  form.onsubmit = event => {
    event.preventDefault()
    // Submitting unchanged input after a lost reply must reuse the same key.
    run(form, pending.get(form))
  }
}
retry.onclick = () => document.querySelector("form:not([hidden])").requestSubmit()
