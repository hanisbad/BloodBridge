import { createClient, encodeFrame, decodeFrame, BridgeError } from "@bloodbridge/client"
import type { Request, Success } from "@bloodbridge/client"

import type { Operations } from "../../../extensions/operations.js"

const client = createClient<Operations>("org.bloodbridge.notes", {
  validatePayload: async (_, value) => !!value,
  validateData: async (_, value) => !!value,
  send(host: string, request: Request) {
    return decodeFrame(encodeFrame({ host, request }))
  }
})
const note = await client.call("note.save", { text: "Hello" })
const saved: Success<{ id: string, text: string }> =
  await client.call("note.get", { id: note.data.id })
const text: string = saved.data.text
const replay: boolean = saved.replayed
const ids: string[] = (await client.call("note.list", {})).data.ids
await client.call("note.delete", { id: ids[0] }, { timeoutMs: 300 })

const custom = createClient<{ echo: [{ msg: string }, { echo: string }] }>("my.example")
const echo: string = (await custom.call("echo", { msg: "Test" })).data.echo
const demo = createClient<Pick<Operations, "ping" | "download.start">>("org.bloodbridge.demo")
const host: string = (await demo.call("ping", {})).data.host
try {
  const sha: string = (await demo.call("download.start", { url: "https://example.org" })).data.sha256
} catch (error) {
  if (error instanceof BridgeError && error.ambiguous) {
    const key: string | undefined = error.idempotencyKey
  }
}

// @ts-expect-error invalid operation
await client.call("note.read", {})
// @ts-expect-error wrong payload
await client.call("note.save", { id: "hello" })
// @ts-expect-error no parameters for list
await client.call("note.list", { id: "none" })
// @ts-expect-error no text in save results
note.data.text
// @ts-expect-error restricted operation map
await demo.call("note.list", {})

import { createSession, type SessionOptions } from "@bloodbridge/client"
const settings: SessionOptions = { idleMs: 15000, maxInFlight: 4, maxPending: 32, maxPendingBytes: 524288 }
const session = createSession<Operations>("org.bloodbridge.notes", settings)
const connected: boolean = session.connected
const result: string = (await session.call("note.save", { text: "New" })).data.id
// @ts-expect-error session operations are checked
await session.call("note.save", { title: "Wrong field" })
// @ts-expect-error sessions cannot use a custom one-shot transport
createSession("org.example.host", { send() {} })
await session.close()

import { connect } from "@bloodbridge/client"
const app = connect<Operations>("org.bloodbridge.notes", { batch:true })
await app.ready()
const connectedSave = await app.call("note.save", {text:"Two"})
const savedId: string = connectedSave.data.id
// @ts-expect-error wrong payload through connect
await app.call("note.save", {title:"One"})
// @ts-expect-error opt-in grouping takes a boolean
connect("org.bloodbridge.notes", {batch:32})
await app.close()

const state: import("@bloodbridge/client").ReceiptState = await client.status("note.save", "action")
// @ts-expect-error no receipt checks for unknown operations
await app.status("not.an.op", "action")
// @ts-expect-error catch misspelled operation names in an explicit read-only list
connect<Operations>("org.example.notes", { readOnly: ["note.geet"] })
const readerSettings: SessionOptions<keyof Operations> = { readOnly: ["note.get"] }
const reader = connect<Operations>("org.example.notes", readerSettings)
connect<Operations>("org.example.notes", {readOnly:["note.list"]})
for await (const wave of reader.groups([{ op: "note.get", payload: { id: "saved" } }])) {
  const offset: number = wave.start
}
// @ts-expect-error preserve the relation between operation name and payload in a group
reader.groups([{ op: "note.save", payload: { id: "saved" } }])
await reader.close()

import { connectWriters } from "@bloodbridge/client"
const writers = connectWriters<Operations>("org.example.notes", { ports: 2 })
await writers.ready()
for await (const group of writers.groups([{ op: "note.save", payload: { text: "hello" } }])) {
  const stop: boolean = group.stop
}
// @ts-expect-error a parallel writer has no ordered call interface
writers.call("note.save", { text: "wrong" })
await writers.close()

import { openJournal } from "@bloodbridge/client/recovery"
const journal = await openJournal("org.example.notes")
const reserved = await journal.reserve("draft", "note.save")
if (!reserved.fresh && await app.status("note.save", reserved.key) !== "unconfirmed")
  await journal.clear("draft", reserved.key)
journal.close()
