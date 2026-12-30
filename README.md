<img src="assets/bloodbridge.png" alt="BloodBridge icon" width="96" height="96">

# BloodBridge

**Build a Windows companion for your browser extension.** Call a named operation from JavaScript or TypeScript, handle it in Blood and get a structured reply. The browser launches the host on demand. Your extension keeps its own interface.

[Download the Windows x64 SDK](https://github.com/hanisbad/BloodBridge/releases/download/v0.8.0/BloodBridge-SDK-0.8.0-win-x64.zip) · [Developer guide](docs/DEVELOPERS.md) · [CLI](packages/cli/README.md) · [Client API](packages/client/README.md) · [Releases](https://github.com/hanisbad/BloodBridge/releases)

## What can I build?

- **A reading list that lives on disk.** Click the toolbar button to save a title. The starter demonstrates file writes, replay protection and recovery after a lost reply.
- **A local search extension.** Keep the index on the desktop and send a query from the browser. Return only matching titles and identifiers.
- **A download queue.** Hand an approved URL to a desktop downloader and show the job status in your extension.
- **An offline writing assistant.** Send selected text to a configured local model after the user opts in. Keep the endpoint and access policy in the host.

The SDK builds on browser native messaging. It handles framing, connection reuse, independent request groups, typed calls, per-user registration and caller checks. For operations with side effects, the host can record outcomes so a worker restart needn't cause a duplicate write.

## First working project

Use Windows x64, PowerShell 7.4+, Node.js 22.12+ with npm, Blood 0.0.25, LLVM Clang, the MSVC C++ build tools and Windows SDK. Extract the SDK ZIP into a new folder. Open PowerShell there.

```powershell
npm init -y
npm install -D ./bloodbridge-cli-0.8.0.tgz
npx bloodbridge init clips --host org.example.clips
cd clips
npx bloodbridge test --session
npx bloodbridge call ping
```

A successful ping returns `org.example.clips`. These checks run the real host without registering it. To try the toolbar example in Chrome, run

```powershell
npx bloodbridge setup --browser chrome
```

Open `chrome://extensions`, enable Developer mode and load `clips/dist/chromium` unpacked. Click the extension on an ordinary web page. **OK** confirms the page title was saved as `clip.txt` inside the data folder printed during setup. Remove the registration with `npx bloodbridge unregister --browser chrome` before moving the project.

For Edge, Brave, Chromium or Firefox, follow the [browser setup table](docs/DEVELOPERS.md#2-connect-the-starter-extension). Already have an extension? [Register your existing IDs](docs/DEVELOPERS.md#4-integrate-an-existing-extension) and add `nativeMessaging` to its permissions.

## Where your code goes

In your extension's background module, import the generated client. The starter's `clip.save` operation returns a local path.

```js
import { connect } from "./client.js"

const desktop = connect("org.example.clips")

export async function saveTitle(title, actionKey) {
  const reply = await desktop.call("clip.save", { title }, { idempotencyKey: actionKey })
  return reply.data.path
}
```

Reserve one key per user action before sending a write. If the reply is lost, consult `desktop.status("clip.save", actionKey)` before deciding what to do. The generated worker includes a persistent journal. See the [recovery guide](docs/DEVELOPERS.md#5-design-for-restarts-and-failures).

On the Windows side, edit `host/main.blood` to define allowed operations. See [how to implement and test a new handler](docs/DEVELOPERS.md#3-add-your-own-operation). The host runs with the user's privileges. Validate every request and keep executable paths, file destinations and authorization decisions under host control.

## Downloads

| Asset | Intended use |
| --- | --- |
| [SDK 0.8.0](https://github.com/hanisbad/BloodBridge/releases/download/v0.8.0/BloodBridge-SDK-0.8.0-win-x64.zip) | Local CLI and client packages, TypeScript declarations, Blood sources, extension starter and offline instructions. |
| [Loopback Preview](https://github.com/hanisbad/BloodBridge/releases/download/v0.8.0/BloodBridge-Loopback-Preview-0.8.0-win-x64.zip) | Separate [read-only Chromium experiment](examples/loopback/README.md). A toolbar click round-trips 64 KiB of synthetic Base64 through a temporary local WebSocket. |

The regular SDK uses native messaging alone. Loopback is experimental and limited to synthetic operations. Neither package installs a system service. These are developer builds. You supply your own product installer, signing and store submissions.

## Build from source

From a checkout with the toolchain above, run

```powershell
npm ci
npm run build
npm test
```

The build produces the SDK in `dist` and two optional example hosts. The default tests cover the Blood library, client, package contents, registration lifecycle, native hosts and a clean SDK installation. The download example needs a separate [Blood Download Manager](https://github.com/hanisbad/Blood-Download-manager) executable. Set `BLOODBRIDGE_DM` to its absolute path to include that integration. The local model test uses a mock.

- `npm run test:sdk -- --browser chrome,edge,brave,firefox` exercises installed browsers headlessly with temporary profiles and registrations. Select the browsers available on your machine.
- `npm run build:preview` packages the separate loopback example. [Preview tests and benchmark instructions](research/dual-port/README.md) describe the additional requirements.
- [Client tests](packages/client/test) cover failure handling and type inference. The [glossary](GLOSSARY.md) explains action keys and receipts.

## License

[MIT](LICENSE)
