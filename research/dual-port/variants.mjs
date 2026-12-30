import {copyFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'

// Only the throwaway CLI project gets the experimental Windows bindings.
export function prepare(project, profile = false) {
  const copy = (source, target) => copyFileSync(new URL(source, import.meta.url), path.join(project, target))
  copy('main.blood.txt', 'host/main.blood')
  for (const name of ['package', 'routing', 'host', 'socket']) {
    copy(name + '.blood.txt', 'bridge/' + name + '.blood')
  }
  for (const name of ['native.c', 'loopback.c', 'profile.c']) copy(name, 'bridge/' + name)
  writeFileSync(path.join(project, 'bridge/settings.blood'), 'namespace bridge\npriv const PROFILE: bool = ' + profile + '\n')
}
