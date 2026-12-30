# BloodBridge CLI

Create a native messaging host for your browser extension. Windows x64, Node.js 22.12+, Blood 0.0.25, LLVM Clang, MSVC and Windows SDK are required for building hosts. The generated host uses a Windows subsystem executable and communicates on the pipes supplied by the browser. The starter reuses one process for short calls and groups independent requests automatically. Long commands can run separately.

## First project

Extract the SDK archive, open PowerShell there, then run the following. Choose just the browsers you want. To try the host without changing browser registration, use `npx bloodbridge test` in place of the setup command.

```powershell
npm init -y
npm install -D ./bloodbridge-cli-0.8.0.tgz
npx bloodbridge init clips --host org.example.clips
cd clips
npx bloodbridge setup --browser edge,brave,firefox
```

`setup` compiles the host, checks both caller formats with a read-only ping, and registers and verifies the selected browsers for the current Windows user. It leaves browser windows and profiles alone. Add `--dry-run` to preview the registrations without building or writing files. The choices are `chrome`, `edge`, `brave`, `chromium`, `firefox` or `all`. Separate multiple names with commas.

| Browser | Load the example after setup |
| --- | --- |
| Edge | Open `edge://extensions`, enable Developer mode and load `dist/chromium` unpacked. |
| Brave | Open `brave://extensions`, enable Developer mode and load `dist/chromium` unpacked. |
| Chrome or Chromium | Open `chrome://extensions`, enable Developer mode and load `dist/chromium` unpacked. |
| Firefox | Open `about:debugging#/runtime/this-firefox`, choose Load Temporary Add-on and select `dist/firefox/manifest.json`. Load it again after restarting Firefox. |

On an ordinary web page, click the extension action. The starter saves the page title as `clip.txt` under the data folder printed by the build. An OK badge confirms success. There is no popup. For your own extension, use the existing-ID workflow below.

**Brave and Chromium share one Windows native host registration.** Registering or removing either affects both. Selecting both creates one entry. To uninstall, run `npx bloodbridge unregister --browser edge,brave,firefox` before moving the project, then remove the extensions separately. Saved data stays on disk.

### Recovering a toolbar save

The generated worker reserves one action in IndexedDB before sending it. Only its operation and random key persist there. On startup or the next click, a pending action triggers a read-only `status` check. All tabs share the same pending action and badge. It shows `OK` for the last confirmed save, `!` for an error and `?` when the outcome is still unknown. A confirmed check closes the old action. Click again for a new save.

If the question mark persists, inspect the key in the extension worker console, run `npx bloodbridge receipt KEY`, then check the actual application output. An absent record cannot prove that a save failed. The starter intentionally keeps the slot reserved until you resolve it. After manual reconciliation, use the following in your extension module, substituting your own host. Call it only with the specific key you verified.

```js
import { openJournal } from "./recovery.js"

async function acknowledgeAfterReview(verifiedKey) {
  const journal = await openJournal("org.example.clips")
  try {
    return await journal.clear("toolbar", verifiedKey)
  } finally {
    journal.close()
  }
}
```

For a product, put that explicit decision in your own recovery UI. A stale key will leave a newer action untouched. Clearing the pending action does not delete a file or native receipt.

## Exercise your handler without a browser

Run these commands from the generated project in PowerShell 7. The test compiles the project, checks both caller formats and sends two additional pings over each negotiated connection. On a 0.5 or later host it also checks a group of two pings with separate IDs and replies. It closes stdin and verifies that each host exits successfully. No browser registration is required.

```powershell
npx bloodbridge test --session
npx bloodbridge call ping
'{"title":"From PowerShell"}' | npx bloodbridge call clip.save - --key example_1
npx bloodbridge receipt example_1
```

`call` invokes the real handler. The example creates a file. Supply a JSON object as the second argument or use `-` to read UTF-8 JSON from stdin. The default payload is `{}`. Use `--browser firefox` to exercise Firefox's caller arguments or `--timeout-ms 60000` for a longer wait. A successful call writes its JSON response to stdout. Operation errors go to stderr with a nonzero exit status. Rerunning the save with the same key and payload returns the stored result and `replayed: true`. Use a new key for each new action.

### Inspecting and retiring receipts

`receipt KEY` checks local storage without executing an operation or creating a folder. A `completed` record includes its original result, including recorded failures. For `pending`, `damaged` or `unsafe`, inspect the application's own data before deciding how to recover. A `missing` result alone cannot prove a write never happened. These commands cover the generated project's host-specific directory under `%LOCALAPPDATA%\BloodBridge` or `BLOODBRIDGE_DATA_DIR`. Custom storage needs its own recovery procedure.

The starter stores `files\k-KEY\clip.txt` separately from `receipts\k-KEY\receipt.json`. The CLI keeps receipts indefinitely by default. To preview removing older records while preserving the 500 newest eligible records, run the first command below. Review the keys, stop writers, and run the second command only when the retry window for those actions has ended.

```powershell
npx bloodbridge prune --keep 500 --older-than-days 30
npx bloodbridge prune --keep 500 --older-than-days 30 --apply
```

You can supply either filter or both. Age uses the receipt file's last modification time, in 24-hour days. Cleanup skips incomplete, unreadable, linked and mixed-content folders such as the older starter's folders containing `clip.txt`. It never recursively deletes a directory. **Removing a receipt ends replay protection.** Keep backups and never automatically retry an expired key. The starter refuses to overwrite a saved clip even if the receipt has been removed. Custom handlers must define their own retention rules.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Missing compiler or stale build | Run `npx bloodbridge doctor`. It checks tools, project inputs, generated scripts and manifests, the x64 executable and native pings. Rebuild when a reported file changes. |
| An exclamation mark appears on the toolbar | Run `npx bloodbridge doctor --browser firefox` or supply your browser. Check that the extension ID matches the ID printed by the CLI. |
| Unsure whether your handler works | Run `npx bloodbridge test`. It runs Blood checks and uncached tests, rebuilds, then sends two native pings over stdin. No browser launch or registration is involved. |
| Lost reply | Inspect `npx bloodbridge receipt KEY`. Retry only with the same payload and key if the handler supports receipts and the key is still covered. |
| `UNSUPPORTED_SESSION` | Upgrade the native library and host entry point, then run `npx bloodbridge test --session`. A one-shot client can still use the old host. |
| Linker reports that host.exe is in use | Close live sessions with `await session.close()` or let them idle out. Wait for the host to exit, then rebuild. |

Keep `bloodbridge.json` with your project. It holds the public Chromium key and caller IDs. The generated public key provides a stable development ID. Use your store identities for distribution.

## Updating an installation

Install the new CLI alongside a copy of the old project and run `npx bloodbridge init example` in a fresh directory. Compare `example/bridge/`, the declaration files, `worker.js` and `host/main.blood` with your project. Merge the library and declarations. Keep your host name, caller IDs, existing operations, data locations and extension code. A CLI update leaves your copied sources alone.

For a 0.6 project, install the new CLI and rebuild to update the extension client. To enable compact frames, also update the `bridge` library from a fresh starter, including `compact.blood`, then rebuild and reload the extension. Keep your own handler, identity and project configuration. The client negotiates compact messages per port and uses ordinary frames with older hosts.

For a 0.5 project, rebuild to create the new build record. Your existing sessions and replay receipts still work. To support caller-scoped lookups, use the new entry point and wrap receipt-producing operations in `bridge.record`. The low-level `claim` and `finish` functions remain available. Older, unscoped receipts return `unconfirmed` to a status check. Use the CLI to inspect them locally.

```blood
pub fn main() -> u8 {
    provide { std.sys.Host, bridge.Pipe } {
        bridge.serve_app(identity(), APP_ID) { q => dispatch(q) }
    }
}
```

In a handler, use `bridge.record(root, q) { ticket => save(root, q.idempotency_key, clip.title) }` after payload validation. The lookup reads the same application root as `bridge.data_dir(APP_ID)`. Projects with a custom storage layout need a matching lookup policy. Reserve `bridge.session` and `bridge.status` for the library and keep `ping` read-only.

A 0.4 session host accepts one message at a time. A 0.3 host supports one-shot calls only. Merge the library and entry point above before enabling new features. Run `npx bloodbridge test --session`, update your extension's client bundle and reload it. Check that the session test reports grouped replies for each supported caller. Merge the starter's separate output layout for future saves if you intend to retire receipts. Leave existing data in place.

When upgrading from 0.2.x, unregister Brave with the old CLI before switching to the new package. Version 0.3 uses the Chromium key that Brave reads on Windows. Older projects need the read-only `ping` handler from a fresh project's `host/main.blood` to use `test` and `setup`. Existing `build` and `register` commands also work without that handler.

Keep the host name and folder stable. After a successful build, run the same registration command again to repair missing generated manifests or refresh authorized extension IDs. Use `verify` to check the result. Unregister before changing the host name or relocating the project. A failed build disables new registrations until the next successful build.

For a 0.2.0 installation, run `build` and `register` once with its **original IDs** using the new CLI before changing them. This records the previous identity. A manually changed manifest or a conflicting registration will stop the command. Restore the matching manifest before retrying. If the CLI cannot recognize an older `dist/chromium` folder when you switch to an existing extension, move it aside and rebuild.

The Blood library is copied into each project at creation. Upgrade existing projects by reviewing and merging the updated `bridge/` sources from a fresh project. The CLI leaves your existing source files alone.

## Already have an extension?

Pass its real IDs when creating the companion. Replace these placeholder IDs.

```powershell
npx bloodbridge init companion --host org.example.companion --chromium-id abcdefghijklmnopabcdefghijklmnop --edge-id ponmlkjihgfedcbaponmlkjihgfedcba --firefox-id companion@example.org
cd companion
npx bloodbridge setup --browser chrome,edge
```

Use `--edge-id` only if your Edge listing has a [different ID from the Chrome listing](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging). The generated Chromium-family manifests allow both exact origins, and the host checks both IDs. The browser chooses the launch method. The SDK builds a windowless executable and leaves [browser launch policy](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/NativeHostsExecutablesLaunchDirectly) alone.

Review Firefox data use before distribution. The sample saves a page title, declares `browsingActivity,websiteContent` and requires Firefox 140+. Set `--firefox-data` to the comma-separated required categories for your own extension or update the `firefoxData` array in `bloodbridge.json`. Choose `none` alone only if the extension qualifies. Older configurations retain their original minimum until you add the field. See [Mozilla's data consent guide](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/) and [add-on policies](https://extensionworkshop.com/documentation/publish/add-on-policies/). A temporary installation does not test store approval.

With `--chromium-id`, the CLI leaves the Chromium extension to you. Use your own manifest and add `nativeMessaging` to its permissions. Copy `dist/client.js` into your extension or bundle `@bloodbridge/client`. Use this in a background module for a toolbar action without a popup. If you already have a click handler, put the call inside it.

```js
import { connect } from "./client.js"
const desktop = connect("org.example.companion")
const api = globalThis.browser ?? globalThis.chrome
api.action.onClicked.addListener(async () => {
  try {
    const result = await desktop.call("clip.save", { title: "Hello from my extension" })
    console.log(result.data.path)
  } catch (error) {
    console.warn(error.code, error.idempotencyKey, error.ambiguous)
  }
})
```

Keep one instance in the background module. The first call negotiates the connection. To open it ahead of the first operation, use `await desktop.ready()`. After 15 idle seconds the port closes and the next call reconnects. An explicit `await desktop.close()` is permanent.

For a long list, use `for await (const group of desktop.groups(requests))` and inspect `group.results`. A 0.5 or later host can receive up to 32 calls or 256 KiB in a single message. It executes the calls in order. A group can complete partially. Check `error.ambiguous` and the receipt before retrying any write. The client never retries automatically. The default limits are 32 outstanding operations, 64 pending calls and 8 MiB of pending request bodies. The 30-second timeout includes queueing. Use `createClient` for separate processes on long-running operations or `createSession` for a port with grouping off by default.

The `activeTab` permission in the starter is needed only for its tab-title example. You control the events, permissions, operation names, payloads and UI. The extension never needs the compiler, Node.js, the popup demo or a running HTTP service.

Edit `host/main.blood` to define your own allowed operations. Validate data inside the host, even when using a typed client. `bridge.decode_payload<T>` decodes a struct with `@derive(std.Json)`. `bridge.record` provides replay receipts and caller-scoped outcomes for operations with side effects. The sample uses an app-specific directory under `%LOCALAPPDATA%\BloodBridge`. Use `bridge.data_dir_at` with an app-owned absolute path for other storage. The example honors `BLOODBRIDGE_DATA_DIR` for development.

Keep the executable and manifests at stable paths after registration. Registration uses the current user's registry and Windows PowerShell. The CLI checks project sources, the executable and generated extension files against the last successful build. It refuses to overwrite foreign registrations. If you include other build inputs outside the generated directories, track those in your own build. The starter and browser samples are unsigned development builds.
