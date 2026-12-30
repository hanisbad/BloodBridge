# @bloodbridge/client

Add `nativeMessaging` to your extension manifest and register the companion host for your extension ID. Use a background worker or other privileged extension context. Bundle the client or copy `index.js` alongside your worker as `client.js` and import `./client.js`. The package has no runtime dependencies. Node 22.12+ supports both `import` and `require`.

```ts
import { connect, BridgeError } from "@bloodbridge/client"

type Clips = { "clip.save": [{ title: string }, { path: string }] }
const desktop = connect<Clips>("org.example.clips")
const payload = { title: "Save this title" }
const key = crypto.randomUUID()

async function save() {
  try {
    const result = await desktop.call("clip.save", payload, { idempotencyKey: key })
    return result.data.path
  } catch (error) {
    if (error instanceof BridgeError && error.ambiguous) {
      // Keep the same payload and key if the user decides to call save() again.
      console.warn("Save outcome unknown", error.idempotencyKey)
    }
    throw error
  }
}
```

In JavaScript, omit `<Clips>`. Match the host name and payloads to your own app. Optional `validatePayload(op, payload)` and `validateData(op, data)` callbacks check app-specific shapes at runtime. Return `true` to accept, or a promise resolving to `true`. Rejecting the payload prevents delivery. Rejecting the reply leaves the outcome ambiguous. Always validate inputs in the native handler too.

## One call or a session

Keep one `connect(host)` instance in your background module. Its first call opens a native port and checks the host identity and capabilities before sending application data. To move startup earlier, call `await desktop.ready()` when you know work is coming. This only negotiates the connection. You can skip it entirely.

Use `groups` for a long list. It waits for every result in the current group, keeps the original order and admits the next group only when you ask for it. Check each result even when the group stops.

```ts
async function saveTitles(titles: string[], signal?: AbortSignal) {
  const requests = titles.map(title => ({
    op: "clip.save" as const, payload: { title },
    options: { idempotencyKey: crypto.randomUUID() }
  }))
  for await (const { start, results, stop } of desktop.groups(requests, { signal })) {
    for (const [index, item] of results.entries()) {
      if (item.status === "fulfilled") console.log(start + index, item.value.data.path)
      else console.warn(start + index, item.reason.code, item.reason.idempotencyKey)
    }
    if (stop) console.warn("Check these results before continuing", start + results.length)
  }
}
```

The default group width is the smaller of the port limits and 64. Use `{ width: 8 }` for smaller groups. The iterator stops after uncertainty, a connection failure, an invalid reply, timeout or full queue. A normal application error leaves later groups eligible. Cancelling the signal stops admission at the next group boundary. Already posted calls still return outcomes. An independent group can partially succeed and has no rollback. Use a dedicated connection for large jobs. Calls in another loop still count against the same limits.

With a 0.5 or newer host, calls queued together can share a browser message. Small calls from the same turn share a microtask. Large messages may post immediately. A group holds up to 32 operations and 256 KiB of JSON. Bigger bursts split. A single request up to 4 MiB can go alone. Responses can span multiple frames of at most 1 MiB each. The host processes operations in order. An operation error leaves other results intact. A host interruption can leave some writes finished and others unstarted.

| Factory | When to use it |
| --- | --- |
| `connect(host)` | Reuse one port and automatically group short calls. The starter uses this. |
| `connect(host, { readOnly: ["ping", "item.get"] })` | Allow only the named application operations. Use up to 64 in flight for bursts of short reads. |
| `connectWriters(host)` | Run independent file writes across four native ports. |
| `createSession(host)` | Reuse a port with four outstanding calls and grouping off by default. |
| `createClient(host)` | Start a separate process per call for long commands, one-shot hosts or a custom transport. |

Both session factories check `bridge.session`. A 0.4 host supports a persistent port and receives individual messages. A 0.3 host cannot negotiate sessions. An incompatible response fails with `UNSUPPORTED_SESSION` before the client posts a write. Use `createClient` for these older hosts. All factories take a JSON snapshot before invoking a payload validator.

| Setting | Default for `connect` | Meaning |
| --- | ---: | --- |
| `batch` | `true` | Group calls if the host advertises support. Set to `false` to send separate messages. |
| `idleMs` | 15000 | Disconnect after this many milliseconds with no pending calls. The next call reconnects. |
| `timeoutMs` | 30000 | Per-call deadline in milliseconds, including validation, queueing, negotiation and reply. |
| `maxInFlight` | 32 | Posted operations still awaiting replies. This also limits the group size. |
| `maxPending` | 64 | All admitted calls, including those awaiting validation or a reply. |
| `maxPendingBytes` | 8388608 | Combined UTF-8 request envelope sizes for all admitted calls. |

Numeric options take positive integers up to 2147483647. Calls are posted in admission order and replies matched by ID. A slow handler delays later calls on that port. A duplicate active ID fails with `DUPLICATE_ID`. Exceeding a pending limit fails with `QUEUE_FULL`. Both are local rejections. For large inputs, await each group of up to 32 before submitting the next one.

`desktop.connected` indicates that the current port completed negotiation. The browser or host can still disconnect at any time. `await desktop.close()` permanently closes this instance and rejects unfinished calls. Await the work you need first. To resume after an explicit close, create a new instance. A timeout while waiting for a posted reply retires the port. Lost connections and invalid reply envelopes also retire it. A later call opens a fresh port. No queued work moves automatically to another port.

### Large messages and independent writes

With a 0.7 host, `connect()` automatically negotiates compact messages. A burst of empty payloads can share an operation name when every ID doubles as its key. Each request still runs its own handler. A large message with an exact repeating span can carry a prefix, a repeat count, one copy of the span and a suffix. The host expands it before validation and dispatch. The client restores and checks the complete response. No data is cached between messages. Set `batch: false` to use single JSON requests without either compact format.

Chromium can pair two ordinary requests of 64 to under 128 KiB on a 0.7 port. Larger requests and compact text packets travel individually. The client caps these large transfers at eight outstanding calls, or a lower `maxInFlight`. Firefox groups ordinary messages up to the negotiated limits. With older hosts, the client keeps the previous behavior. All byte budgets use the original UTF-8 envelope size with JSON escaping, before compression.

Use plain JSON objects with enumerable data properties, dense arrays, well-formed strings and finite numbers. Convert Maps, Sets, dates and typed arrays explicitly. The client rejects getters, hidden properties, symbol keys, custom conversions, unpaired surrogates and negative zero. It copies nested payloads and counts their encoded bytes before queuing them.

`readOnly` is an application allowlist. Declare only side-effect-free operations. In TypeScript, pass the list directly to `connect<Clips>(host, options)` or type a reusable options object as `SessionOptions<keyof Clips>` to catch misspelled operation names. The SDK rejects unlisted calls locally with `READ_ONLY`. The host must still validate the caller and implement each operation safely. Keep a separate port for slow handlers if a short read must finish while they run.

```js
import { connectWriters } from "@bloodbridge/client"

const writers = connectWriters("org.example.clips", { ports: 4 })
try {
  // Each key represents one independent action. Save these keys before submitting.
  const work = items.map(({ title, key }) => ({
    op: "clip.save", payload: { title }, options: { idempotencyKey: key }
  }))
  for await (const group of writers.groups(work)) {
    await recordOutcomes(group.start, group.results)
  }
} finally {
  await writers.close()
}
```

Supply your own `items` and `recordOutcomes`. The pool exposes `groups`, `ready` and `close`. Each port needs a separate native process. Two or four ports share a maximum of 32 posted calls. Each port has a 4 MiB pending request budget. For large requests, reduce the group width to stay within each port's budget. Calling `ready()` starts every process, so keep a single `connect` for occasional saves. Use the pool only if all handlers can safely run concurrently. There is no cross-port execution order. A write followed by a read of that file belongs on one port, and the read should await the write.

## Results and recovery

Each call generates a fresh request ID. Its idempotency key defaults to that ID. Pass `{ id, idempotencyKey, timeoutMs }` as the optional third argument to override these defaults. A new action needs a fresh key. Your host decides which actions return saved receipts on replay.

The default timeout is 30 seconds, including asynchronous validation in both one-shot and session calls. A slow input check cannot send after the deadline. A late output check leaves the outcome uncertain. Use a longer timeout such as `135000` ms for downloads. A timeout stops waiting. It cannot guarantee cancellation of the native action. The client never retries automatically. For session failures, an operation rejected before posting has `ambiguous: false`. Posted operations without a known result have `ambiguous: true`. A local `TOO_LARGE` rejects the request before sending. A host `too_large` reply means the result was too large to return and the action might already have completed. A `pending` reply means an earlier attempt claimed the key but its outcome remains unknown. Check the saved result, or run `npx bloodbridge receipt KEY` in the companion project. Reconcile a pending action manually. Never repeat an expired key automatically.

### Recover a lost reply

```js
const state = await desktop.status("clip.save", key)
```

The 0.6 starter routes this read-only request through `bridge.serve_app`. Use `bridge.record` in your handler to bind a receipt to the caller, operation and key. The status call sends the operation and key without the old payload. It skips application validators and returns one string.

| State | What the caller knows |
| --- | --- |
| `recorded_success` | The host recorded success. The file may have moved or been deleted since then. |
| `recorded_failure` | The host recorded an error. Check the application's own state before retrying. |
| `unconfirmed` | There is no usable matching record. The action may still have happened. |

An earlier host may reject the lookup with `unknown_op`. The client never turns a failed lookup into permission to repeat a write. Legacy receipts can still replay an identical request. A missing caller, key or operation prevents a status match. Reserve `bridge.session` and `bridge.status` for the SDK.

The optional `@bloodbridge/client/recovery` entry point exports `openJournal(host)` for extension contexts with IndexedDB. A journal has one pending action per named slot. Call `await journal.reserve("toolbar", "clip.save")` and send only if `fresh` is true. Otherwise check the existing action via `desktop.status(action.operation, action.key)`. On startup, `await journal.read("toolbar")` returns that pair or `undefined`. Clear a known or manually resolved outcome with `await journal.clear("toolbar", action.key)`. A late acknowledgement cannot erase a different key. Always close the database with `journal.close()`. The journal stores no payload. Use separate slots for distinct workflows and keep only as many as your app can reconcile.

Calls resolve with the success envelope including `data`, `receipt.key` and `replayed`. They reject with `BridgeError` on validation, transport, protocol or host failures. See [index.d.ts](index.d.ts) for the generic request and reply types.

For a `TRANSPORT` error, inspect `error.cause?.message` for the browser's original diagnostic. In a CLI project, run `npx bloodbridge doctor --browser edge` with the affected browser name. Confirm that your installed extension ID matches the registered ID. A lost reply can occur after a successful write, so check `error.ambiguous` before retrying.

For a custom transport, pass `{ send: (host, request) => response }` to `createClient`. It may return a promise. The browser already handles framing. For a stdio transport, `encodeFrame(value, limit)` produces one native-endian length-prefixed UTF-8 message, and `decodeFrame(bytes, limit)` consumes one complete frame. The default body limits are 4 MiB for encoding requests and 1 MiB for decoding responses.
