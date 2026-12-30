import bridge = require("@bloodbridge/client")
import type { Operations } from "../../../extensions/operations.js"
const client = bridge.createClient<Operations>("org.bloodbridge.demo")
const reply: Promise<bridge.Success<{ text: string }>> =
  client.call("ai.complete", { prompt: "Hello" }, { idempotencyKey: "once" })
// @ts-expect-error missing PNG data
client.call("screenshot.save", {})

const session = bridge.createSession<Operations>("org.bloodbridge.notes")
const closed: Promise<void> = session.close()

const fast = bridge.connect<Operations>("org.bloodbridge.demo")
const prepared: Promise<void> = fast.ready()
const fastResult: Promise<bridge.Success<{ text: string }>> = fast.call("ai.complete", {prompt:"Hi"})
fast.close()

import recovery = require("@bloodbridge/client/recovery")
const pending: Promise<recovery.ActionJournal> = recovery.openJournal("org.bloodbridge.notes")
const writers = bridge.connectWriters<Operations>("org.bloodbridge.notes")
const states: Promise<bridge.ReceiptState> = fast.status("note.save","attempt")
writers.close()
