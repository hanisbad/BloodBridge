// App-specific validation stays out of the shared client.
const validToken = value => typeof value === "string" && /^[a-z0-9_-]{1,64}$/.test(value)

function validPayload(op, payload) {
  const keys = Object.keys(payload)
  const only = name => keys.length === 1 && typeof payload[name] === "string" && payload[name].length > 0
  switch (op) {
    case "ping":
    case "note.list": return !keys.length
    case "note.get":
    case "note.delete": return only("id") && validToken(payload.id)
    case "note.save": return only("text")
    case "ai.complete": return only("prompt")
    case "download.start": return only("url") && /^https?:\/\//i.test(payload.url)
    case "screenshot.save": return only("png") && !payload.png.startsWith("data:")
    default: return false
  }
}

function validData(op, data) {
  switch (op) {
    case "ping": return typeof data.host === "string"
    case "note.list": return Array.isArray(data.ids) && data.ids.every(validToken)
    case "note.get": return validToken(data.id) && typeof data.text === "string"
    case "note.delete":
    case "note.save": return validToken(data.id)
    case "ai.complete": return typeof data.text === "string"
    case "screenshot.save":
    case "download.start":
      return typeof data.path === "string" && typeof data.sha256 === "string" &&
        /^[a-f0-9]{64}$/i.test(data.sha256)
    default: return false
  }
}

export const contract = { validatePayload: validPayload, validateData: validData }
