import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { afterAll } from 'vitest'
import { shortOrbitHome } from '../processes'

// Every live file runs on a temp data root of its own, never Orbit's real one: short, for the keeper and Codex sockets
// under it. A file may still set its own; this one is removed once the file's tests (and their cleanup) are done,
// read-only skill clones (Antigravity's injection folders) included.
const home = shortOrbitHome()
process.env['ORBIT_HOME'] = home
afterAll(() => {
  execFileSync('chmod', ['-R', 'u+w', home])
  rmSync(home, { recursive: true, force: true })
})
