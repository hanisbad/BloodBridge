import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const root = path.resolve(import.meta.dirname, '..')
export const hosts = JSON.parse(readFileSync(path.join(root, 'identity.json')))
export const hash = data => createHash('sha256').update(data).digest('hex')
export const exe = host => path.join(root, 'dist', host === hosts.notes ? 'BloodBridgeNotes.exe' : 'BloodBridgeDemo.exe')

export async function fixture() {
  const local = path.join(root, 'dist/BloodDM.exe')
  const dm = process.env.BLOODBRIDGE_DM ?? (existsSync(local) ? local : undefined)
  if (dm !== undefined) assert.ok(path.isAbsolute(dm) && existsSync(dm), 'Set BLOODBRIDGE_DM to an absolute BloodDM.exe path')
  const data = randomBytes(240731)
  const calls = []
  const server = createServer(async (request, response) => {
    calls.push(request.url)
    if (request.url === '/test-page') {
      response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'})
      response.end('<body style="background:#bb0826"><h1>BloodBridge fixture</h1></body>')
    } else if (request.url === '/sample.bin') {
      response.writeHead(200, {'Content-Type':'application/octet-stream', 'Content-Length': data.length})
      await new Promise(resolve => setTimeout(resolve, 200))
      response.end(data)
    } else if (request.url === '/api/generate' && request.method === 'POST') {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const json = JSON.parse(Buffer.concat(chunks))
      if (json.prompt === 'redirect') {
        response.writeHead(307, {location:'/should-not-follow'}).end()
      } else if (json.model === 'fixture' && json.stream === false) {
        response.end(JSON.stringify({response:'mock: '+json.prompt, done:true, extra:1}))
      } else response.writeHead(400).end()
    } else response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const parent = realpathSync(tmpdir())
  const dir = mkdtempSync(path.join(parent,'BloodBridge test Ω-'))
  const env = {...process.env, BLOODBRIDGE_DATA_DIR:dir, BLOODBRIDGE_DM:dm,
    BLOODBRIDGE_TEST_MODE:'1', BLOODBRIDGE_TEST_PORT:String(port), BLOODBRIDGE_MODEL:'fixture'}
  function close() {
    server.close()
    server.closeAllConnections()
    assert.equal(realpathSync(dir), dir)
    assert.equal(path.dirname(dir), parent)
    assert.ok(path.basename(dir).startsWith('BloodBridge test Ω-'))
    rmSync(dir, {recursive:true, force:true, maxRetries:4})
  }
  return {dir, env, dm, data, url:'http://127.0.0.1:'+port+'/sample.bin', calls, close}
}
