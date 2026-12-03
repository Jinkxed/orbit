import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { pidAlive } from '../src/main/outside/liveness'

/** Whether a process with this pid exists now. */
export const alive = pidAlive

/**
 * A new empty ORBIT_HOME folder under /tmp, short on purpose: the Unix sockets under it (a keeper's, the Codex
 * app-server's) must stay under macOS's 104-byte path limit, which a tmpdir() path would break.
 */
export function shortOrbitHome(): string {
  const home = `/tmp/ob-${randomBytes(4).toString('hex')}`
  mkdirSync(home, { recursive: true })
  return home
}

/** SIGKILLs every process of `pids` still running, then waits (up to `timeoutMs`) until they are all gone. */
export async function killAll(pids: Iterable<number>, timeoutMs = 3000): Promise<void> {
  const left = [...pids].filter(alive)
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone meanwhile
    }
  }
  const until = Date.now() + timeoutMs
  while (left.some(alive) && Date.now() < until) await new Promise((r) => setTimeout(r, 20))
}
