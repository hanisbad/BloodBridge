# BloodBridge Loopback Preview

Try an experimental read-only transport on Windows x64 with a recent Chrome, Edge or Brave that supports `Uint8Array.toBase64` and `setFromBase64`. The main SDK runs independently. This example opens a temporary loopback WebSocket after a native messaging handshake. It uses synthetic data and never reads the page.

## Run the example

Install PowerShell 7.4+, Node.js 22.12+, Blood 0.0.25, LLVM Clang, MSVC C++ build tools and the Windows SDK. Extract the **Loopback Preview** ZIP into an empty folder. From PowerShell there, run

```powershell
npm init -y
npm install --save-dev ./bloodbridge-cli-0.8.0.tgz
node create-preview.mjs
cd echo
npx bloodbridge build
npx bloodbridge register --browser chrome
npx bloodbridge verify --browser chrome
```

For Edge or Brave use `edge` or `brave` instead. Open your browser's extensions page, enable Developer mode and load **echo/preview** unpacked. The ordinary `dist/chromium` starter expects a different host. Pin the preview and click its toolbar icon. **OK** means the returned 65,536 Base64 characters exactly matched the request. **!** means to inspect the extension worker console. To repeat, click again. The worker keeps a single connection warm until idle.

The generator refuses to reuse an existing `echo` project. To change the example, edit `echo/preview/worker.js` and reload the extension. Native code changes require a rebuild. Remove the extension and run `npx bloodbridge unregister --browser chrome` in `echo` with the target you selected before deleting the project.

## Scope

The adapter accepts a single bounded `text` field. The preview worker allows only `lab.echo`. The test host also supports `lab.change` for changed-reply checks. It does not save files or expose general desktop commands. A blocked local socket fails the example. The standard SDK uses native messaging alone. Keep this experiment separate from production builds.

From the [source repository](https://github.com/hanisbad/BloodBridge), run `npm run build:preview` to assemble the ZIP, then follow the steps above. The build stages the matching transport sources from `research/dual-port` beside the generator.
