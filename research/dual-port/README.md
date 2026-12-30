# Read-only transport experiments

The [preview extension](../../examples/loopback/README.md) uses the binary WebSocket adapter for `lab.echo`. The benchmark uses two independent ports and two hosts for its dual-port comparisons. Its rates do not describe the single-connection toolbar example or the general SDK.

From the repository root on Windows, install the SDK build prerequisites and Chrome. Run the following in PowerShell 7.

```powershell
npm ci
npm run build:preview
$env:Path = "$env:ProgramFiles\LLVM\bin;$env:Path"
$env:BLOOD_CC = 'clang'
$env:PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK = '1'
npm run test:preview
node research/dual-port/run.mjs --suite confirm --browsers chrome --rounds 2 --cycles 40
```

The tests cover malformed frames, origin and ticket rejection, fragmented messages, a failed upgrade and a fresh connection. They create temporary projects and remove their own browser registrations. The benchmark uses headless browser profiles. Use `--browsers chrome,edge,brave` for installed Chromium browsers. Set `BLOODBRIDGE_CHROME_EXE`, `BLOODBRIDGE_EDGE_EXE` or `BLOODBRIDGE_BRAVE_EXE` if the executable is outside a standard installation.

Each measured wave has 64 independent requests. The confirmation suite rotates transport order, checks complete replies and includes both echoed and transformed data. `native` uses direct native ports, `released` uses the packaged SDK and `bytes` uses the experimental binary transport. The runner prints calls per second and writes a timestamped JSON file here. Keep raw reports local because they describe the test environment.

Only use synthetic inputs. This transport opens a temporary IPv4 loopback endpoint and exchanges proofs after native startup. The read-only adapter permits a bounded text field. It has no general-purpose write API.
