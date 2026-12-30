import {appendFileSync, copyFileSync, readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import path from 'node:path'
import {background} from '../../tests/background.mjs'

const local = name => path.join(import.meta.dirname, name)

// Keep the SDK's public exports and the archived client used by the control intact.
// Only the disposable copy exposes the internal session engine to the lab adapter.
export function labModules(dir) {
  const core = path.join(dir, 'session-core.mjs')
  copyFileSync(local('../../packages/client/index.js'), core)
  appendFileSync(core, '\nexport {session, strictJSON, snapshotOf, validToken}\n')
  return [core, local('codec.js'), local('socket.js'), local('ports.mjs')]
}

export async function runLab({dir, current, name, round, binary}, workload, settings, options = {}) {
  const modules = labModules(dir)
  const baseline = local('connection.mjs')
  const hash = createHash('sha256')
  for (const file of [baseline, ...modules, local(workload), local('../../tests/benchmark-fixtures.mjs'),
    local('../../tests/benchmark-tools.mjs')]) hash.update(readFileSync(file))
  const {result, data} = await background({
    name, exe:binary.exe, folder:path.join(dir, name + round), project:current.project, config:current.config,
    workload:'../research/dual-port/' + workload, settings, modules, baseline, timeoutMs:240000, ...options
  })
  return {result, data, scriptHash:hash.digest('hex')}
}
