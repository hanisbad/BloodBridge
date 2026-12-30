# BloodBridge developer guide

BloodBridge connects a browser extension to a Windows program you control. The extension asks for an operation by name. A Blood handler checks the request, does the work and replies. The browser starts a background executable on demand and connects its standard input and output to the extension. You can use this without a popup, a web server or Blood Download Manager.

## 1. Get a working host

Use Windows x64, PowerShell 7.4+, Node.js 22.12+ with npm, Blood 0.0.25, LLVM Clang, the MSVC C++ build tools and Windows SDK. These are build requirements. The SDK contains source and local npm packages. Before distributing a compiled host, test it on a clean machine with the intended Windows runtime dependencies.

Extract **BloodBridge-SDK-0.8.0-win-x64.zip** into an empty writable directory. Open PowerShell 7 there. Check the tools, then install the local CLI. If you already extracted an earlier SDK, use a separate directory.

```powershell
node --version
npm --version
blood --version
$env:Path = "$env:ProgramFiles\LLVM\bin;$env:Path"
clang --version

npm init -y
npm install --save-dev ./bloodbridge-cli-0.8.0.tgz
npx bloodbridge init clips --host org.example.clips
cd clips
npx bloodbridge test --session
npx bloodbridge call ping
```

The CLI creates a new folder, builds a host and tests Chromium and Firefox caller formats through pipes. Look for a successful ping naming `org.example.clips`. No browser registration is needed. Use your own unique dotted host name before shipping.

### Check a real write and its replay protection

```powershell
$key = [guid]::NewGuid().ToString()
'{"title":"My first local clip"}' | npx bloodbridge call clip.save - --key $key
npx bloodbridge receipt $key
'{"title":"My first local clip"}' | npx bloodbridge call clip.save - --key $key
```

Open the returned `data.path`. The file should contain exactly the supplied title. The second response should report `replayed: true` and the same path. The sample keeps outputs under `files\k-KEY\clip.txt` and receipts under `receipts\k-KEY\receipt.json` within the data folder printed during build. Set `BLOODBRIDGE_DATA_DIR` before launching the host to use a different base. A running browser inherits its own environment, which may differ from your terminal.

## 2. Connect the starter extension

Choose only the browsers you use. The following example installs for Chrome and Firefox under your Windows account. To preview the changes first, run the first command.

```powershell
npx bloodbridge setup --browser chrome,firefox --dry-run
npx bloodbridge setup --browser chrome,firefox
npx bloodbridge doctor --browser chrome,firefox
```

Setup builds, checks the host, writes native host manifests and registers their paths under HKCU. It leaves extension installation to you.

| Browser flag | Where to load the extension |
| --- | --- |
| `chrome`, `chromium` | Open `chrome://extensions`, enable Developer mode, choose Load unpacked and select `clips/dist/chromium`. |
| `edge` | Open `edge://extensions` and load the same folder in Developer mode. |
| `brave` | Open `brave://extensions` and load the same folder in Developer mode. |
| `firefox` | In Firefox 140+, open `about:debugging#/runtime/this-firefox`, choose Load Temporary Add-on and select `clips/dist/firefox/manifest.json`. Reload after restarting Firefox. |

Brave and Chromium share a native host registration. Removing either affects both. Open an ordinary HTTPS page and click the extension action. An **OK** badge confirms the page title was saved. **!** signals an error. **?** means a previous write needs reconciliation. Inspect the extension worker console and check its operation key before trying again.

## 3. Add your own operation

Keep `ping` for diagnostics. In `host/main.blood`, insert the following code inside `dispatch`, immediately before the `if q.op != "clip.save"` guard. This example reuses the starter's `Clip` type and returns a trimmed title without writing anything.

```blood
    if q.op == "title.clean" {
        let .Some(clip) = bridge.decode_payload<Clip>(q) else {
            return bridge.failure("bad_payload", "Expected a title")
        }
        if q.payload.len() != 1 || clip.title.trim().is_empty() || clip.title.len() > 8192 {
            return bridge.failure("bad_payload", "Expected one nonempty title up to 8 KiB")
        }
        return bridge.success(Clip { title: clip.title.trim().clone() })
    }
```

```powershell
npx bloodbridge test --session
'{"title":"  Hello  "}' | npx bloodbridge call title.clean -
'{"title":"  "}' | npx bloodbridge call title.clean -
```

The first call should return `Hello`. The second should fail with `bad_payload`. Edit source files outside `dist`, rebuild with `npx bloodbridge build` and reload the extension. Close active sessions before replacing a running executable. Keep `bloodbridge.json` with the project. The CLI generates `host/identity.blood` from it.

## 4. Integrate an existing extension

From the directory where you installed the CLI, create a separate project. Replace the example identifiers with the IDs of your actual extensions. Omit `--edge-id` if Edge uses the same ID as Chrome.

```powershell
npx bloodbridge init companion --host org.example.companion --chromium-id abcdefghijklmnopabcdefghijklmnop --edge-id ponmlkjihgfedcbaponmlkjihgfedcba --firefox-id companion@example.org
cd companion
npx bloodbridge setup --browser chrome,edge,firefox
```

With a supplied Chromium ID, use your existing extension. Add `nativeMessaging` to the manifest's permissions and copy `dist/client.js` next to your background module. For bundlers, install the local `bloodbridge-client-0.8.0.tgz` in the extension project and import from `@bloodbridge/client`. The local CLI already supplies the JavaScript client for the starter.

```js
import { connect } from "./client.js"

const desktop = connect("org.example.companion")
const api = globalThis.browser ?? globalThis.chrome

api.action.onClicked.addListener(async () => {
  try {
    const result = await desktop.call("ping", {})
    console.log("Connected to", result.data.host)
  } catch (error) {
    console.error(error.code, error.message)
  }
})
```

Use this listener for an action without a popup. With a popup, call from a privileged extension context or send a validated request to the background module. Web pages and content scripts should never choose arbitrary native operations. Review your Firefox consent categories in `firefoxData` before distribution.

## 5. Design for restarts and failures

- Reuse one connection per background module. The first call connects automatically. Use `await desktop.ready()` to connect early. Idle sessions can reconnect. An explicit `await desktop.close()` permanently closes that instance.
- For a write, persist a unique key **before** calling `desktop.call("clip.save", {title}, {idempotencyKey: key})`. In the host, wrap the effect with `bridge.record` as in the starter. Keep the payload and key unchanged for a retry of the same action.
- If `error.ambiguous` is true, the effect may already have happened. Call `await desktop.status("clip.save", key)`. A result of `recorded_success` or `recorded_failure` describes the recorded outcome. For `unconfirmed`, check the app's own storage and the receipt. Avoid automatic retries with a fresh key.
- The starter uses IndexedDB to reserve one pending toolbar action across worker restarts. See `worker.js` and the CLI README for manual reconciliation. Removing receipts ends replay protection. Keep them for at least your retry window.
- Use `desktop.groups(requests)` for independent work and inspect every outcome. A group can partially succeed. Send references instead of large files where possible. Keep long jobs separate from short interactive calls.

## 6. Choose a use case and set boundaries

| Workflow | Request | Host responsibility |
| --- | --- | --- |
| Research notebook | `clip.save` with a title | Write to a dedicated folder, return the path and record the result. Included in the starter. |
| Local document index | `index.search` with a query and limit | Search an approved collection and return a bounded set of matches. |
| Desktop download queue | `download.enqueue` with a URL | Validate scheme and destination policy, enqueue once and return a job ID. |
| Local model assistant | `summary.create` with selected text | Ask for consent, limit input, use a configured endpoint and report timeouts. |
| Build dashboard | `project.status` with a known project ID | Map the ID to an approved location and return structured status. |

The remaining rows are design examples. Each needs its own handler. Give the host an explicit list of supported operations. Reject extra fields, unknown names, arbitrary file paths, command strings and caller-supplied executable locations. Validate sender, payload and permissions in the extension too. A native host runs with the user's privileges. An extension ID check alone cannot authenticate a local process that launches the executable directly.

## 7. Ship, diagnose and remove

Distribute the extension and its matching compiled host separately. Give the host a stable installation path, keep exact extension IDs in the native manifests and supply a per-user registration and removal step. Test a clean install, upgrade, browser restart and uninstall. The SDK is a developer toolkit. It does not sign executables or submit store listings.

| Symptom | Check |
| --- | --- |
| Host missing or forbidden | Compare the loaded extension ID with `bloodbridge.json`, run `npx bloodbridge verify --browser chrome` and repeat setup for the correct target. |
| Stale build or executable in use | Close live sessions, rebuild and reload the extension. Run `npx bloodbridge doctor`. |
| Lost save reply | Inspect `npx bloodbridge receipt KEY`, then check the saved file before resolving the pending action. |
| Host exits immediately | Run `npx bloodbridge test --session` and `call ping`. Reserve stdout for protocol frames. |

Before moving or removing a project, run `npx bloodbridge unregister --browser chrome,firefox` with the browsers you selected. Remove the extension separately. Saved data and receipts remain on disk.

See the [CLI reference](https://github.com/hanisbad/BloodBridge/tree/v0.8.0/packages/cli) and [client reference](https://github.com/hanisbad/BloodBridge/tree/v0.8.0/packages/client) for the full API and upgrade guidance.
