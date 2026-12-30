import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"

const source = new URL(".", import.meta.url)
const root = new URL("../", source)
const { key, chromium, firefox, demo, notes } = JSON.parse(await readFile(new URL("identity.json", root)))
const { version } = JSON.parse(await readFile(new URL("packages/client/package.json", root)))

const digest = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex")
const id = digest.slice(0, 32).replace(/./g, digit => "abcdefghijklmnop"[parseInt(digit, 16)])
if (id !== chromium) throw new Error("Chromium key does not match identity.json")

for (const browser of ["chromium", "firefox"]) {
  const dir = new URL("dist/" + browser + "/", root)
  const manifest = {
    manifest_version: 3,
    name: "BloodBridge",
    version,
    description: "Save notes and screenshots, download files with BloodDM and ask a local AI.",
    permissions: ["activeTab", "nativeMessaging"],
    icons: {16:"icon16.png", 32:"icon32.png", 48:"icon48.png", 128:"icon128.png"},
    action: { default_title: "BloodBridge", default_popup: "popup.html" }
  }
  if (browser === "chromium") manifest.key = key
  else manifest.browser_specific_settings = {
    gecko: {
      id: firefox, strict_min_version: "140.0",
      data_collection_permissions: { required: ["browsingActivity", "websiteContent", "personalCommunications"] }
    }
  }

  await mkdir(dir, { recursive: true })
  for (const file of Object.values(manifest.icons))
    await copyFile(new URL("assets/" + file, root), new URL(file, dir))
  for (const file of ["popup.html", "popup.css", "popup.js", "contract.js"])
    await copyFile(new URL(file, source), new URL(file, dir))
  await copyFile(new URL("packages/client/index.js", root), new URL("client.js", dir))
  await writeFile(new URL("hosts.js", dir), "export default " + JSON.stringify({ demo, notes }) + "\n")
  await writeFile(new URL("manifest.json", dir), JSON.stringify(manifest, null, 2) + "\n")
}
