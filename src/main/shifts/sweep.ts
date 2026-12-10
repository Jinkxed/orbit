/**
 * Ends what a shift worker left running. Codex starts each command as the leader of a process group of its own, and
 * a command outlives the app-server that started it (probed 2026-12-10, codex 0.174.0-alpha.17: a loop still wrote its
 * heartbeat after Orbit's app-server was stopped mid-turn, adopted by launchd). It stays inside the fence, but out of
 * Orbit's reach, and could change the workspace under a check. So before Orbit checks a result, and once a worker's turn
 * was cut off, stopped or taken over, every process the worker could have started that works in the item's workspace,
 * or names it or the attempt's scratch folder on its command line, is ended with its whole process group. The
 * engineer's own processes there (Orbit's terminal on the worker's thread, a shell or editor pointed at the workspace)
 * are reported, never signalled.
 */
import { type ListedProcess, listProcesses, pidAlive } from '../outside/liveness'
import { isInside, realOrResolved } from '../paths'
import { sleep } from '../timeout'

/** How long a process group has after SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 3000
const POLL_MS = 100

/** A Codex app-server's command line: the native binary, or the npm package's script that starts it. */
const APP_SERVER = /(?:^|\/)codex(?:\.js)? app-server(?:\s|$)/

/** What a sweep did: the command lines of the process groups it ended, and of processes it found but left alone. */
export interface Swept {
  ended: string[]
  left: string[]
}

/**
 * Whether the worker could have started this process: launchd adopted it (ppid 1: a command that outlived the
 * app-server that started it, what the sweep is for), or it descends from a Codex app-server (Orbit starts the
 * worker's, and every command a thread runs descends from its server). A shell, terminal or editor the engineer started
 * descends from neither.
 */
function startedByWorker(table: ReadonlyMap<number, ListedProcess>, pid: number): boolean {
  const ppid = table.get(pid)?.ppid ?? 0
  if (ppid === 1) return true
  const seen = new Set<number>()
  for (let p = ppid; p > 1 && !seen.has(p); p = table.get(p)?.ppid ?? 0) {
    seen.add(p)
    if (APP_SERVER.test(table.get(p)?.command ?? '')) return true
  }
  return false
}

/**
 * Ends the process groups led by a process the worker could have started (startedByWorker) working inside `root` or
 * naming `root` or `scratch` on its command line, other than Orbit, its ancestors, and any whose whole command line is
 * one of `spare` (an exact match, so a command that only mentions a spared program is not spared). Only a group whose
 * leader is such a process is ended: every command Codex runs leads its own group, so its children go with it, while a
 * process that is a member of someone else's group (an MCP server Codex started in its own) is never the reason a group
 * is ended. Every other process found (a member of such a group, or one the worker could not have started) is reported
 * as left. Resolves once the groups ended are gone.
 */
export async function endLeftovers(root: string, scratch: string | null, spare: readonly string[] = []): Promise<Swept> {
  const paths = scratch ? [root, scratch] : [root]
  const [real, { table, cwds, ours }] = await Promise.all([Promise.all(paths.map(realOrResolved)), listProcesses()])
  const inside = [...new Set([root, real[0]!])]
  const named = [...new Set([...paths, ...real])]
  const ownGroup = table.get(process.pid)?.pgid
  const found = new Set<number>()
  for (const [pid, cwd] of cwds) if (inside.some((r) => isInside(r, cwd))) found.add(pid)
  for (const [pid, info] of table) if (named.some((n) => info.command.includes(n))) found.add(pid)
  const candidates = [...found].flatMap((p) => {
    const info = table.get(p)
    return info && !ours.has(p) && !spare.includes(info.command) ? [{ pid: p, ...info }] : []
  })
  const leaders = candidates.filter((c) => c.pgid === c.pid && c.pid > 1 && c.pid !== ownGroup && startedByWorker(table, c.pid))
  const groups = new Map(leaders.map((c) => [c.pid, c.command]))
  // Found, but in no group ended here: left alone, and reported.
  const left = candidates.filter((c) => !groups.has(c.pgid)).map((c) => c.command)
  for (const pgid of [...groups.keys()]) {
    try {
      process.kill(-pgid, 'SIGTERM')
    } catch {
      groups.delete(pgid)
    }
  }
  const groupAlive = (pgid: number) => pidAlive(-pgid)
  const until = Date.now() + TERM_GRACE_MS
  while ([...groups.keys()].some(groupAlive) && Date.now() < until) await sleep(POLL_MS)
  for (const pgid of groups.keys()) {
    try {
      if (groupAlive(pgid)) process.kill(-pgid, 'SIGKILL')
    } catch {
      // gone meanwhile
    }
  }
  return { ended: [...groups.values()], left }
}
