import { chmod, lstat, readFile, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProcessInfo } from '../detached'
import { isMissing } from '../fsErrors'
import { shellQuote } from './claudeSettings'

/**
 * The scripts older builds wrote in Orbit's hooks folder for other programs to run by path; Orbit's hook commands and
 * session tools relay now carry their scripts inline, so no build writes them any more:
 * - claude-approval-signal.sh, which Claude's Notification hook ran before the forwarder covered that event;
 * - orbit-approval-forwarder.pl, which Claude's and Codex's approval hooks ran (their user hooks files named it);
 * - orbit-session-tools.pl, the relay a run's `orbit` MCP server ran (its CLI's command line, or the thread config
 *   Orbit gave Codex's app-server, named it).
 *
 * A CLI loads its hooks and MCP servers when it starts and may run them again later from what it loaded, so a session
 * started while a hooks file named one of these can run it long after the file stopped naming it, and nothing outside
 * that process shows it. A missing script is worse than an old one: Claude and Codex both take a hook's exit 2 (perl's,
 * for a script it cannot open) as a deny of the approval it asked about.
 */
export const LEFTOVER_SCRIPTS = ['claude-approval-signal.sh', 'orbit-approval-forwarder.pl', 'orbit-session-tools.pl'] as const

/**
 * The mode a leftover is given, with its modification time set to the moment, when Orbit first finds no hooks file
 * naming it: from then on its mtime says since when nothing new could have loaded it. It still runs (perl reads the .pl
 * files; the signal script was run directly). The builds that wrote these files rewrote any whose mode was not 0755
 * (writeScript), so a downgraded build that names one again also clears its mark, and the next launch marks it afresh.
 */
const MARK_MODE = 0o700

/**
 * The programs that load hooks or MCP servers by path (Claude Code, Codex, and whatever runs them), told by their
 * command line: generous on purpose, since one it misses could lose its approvals, and one it wrongly counts only keeps
 * a leftover until it exits.
 */
const LOADER = /claude|codex/i

/** How a leftover's path can appear in a hooks file or a command line: as it is, and shell-quoted as older commands had it. */
const spellings = (path: string): string[] => [path, shellQuote(path)]

/**
 * Removes each leftover script in `hooksDir` nothing can run any more, and returns the paths removed. One is kept
 * while
 * - one of `hooksFiles` (everyHooksFile) names it, or any of them cannot be read (so may), or
 * - a running process names it on its command line (a run an older build started, or the script running now), or
 * - a Claude Code or Codex process started before its mark (MARK_MODE): one that may have loaded it when a hooks file
 *   or an older build's run named it.
 * With no leftover in the hooks folder it reads nothing more and starts no process.
 */
export async function removeLeftoverScripts(
  hooksDir: string,
  hooksFiles: string[],
  listProcesses: () => Promise<ProcessInfo[]>,
  now = Date.now(),
): Promise<string[]> {
  const found = await Promise.all(
    LEFTOVER_SCRIPTS.map(async (name) => {
      const path = join(hooksDir, name)
      const st = await lstat(path).catch(() => null)
      return st?.isFile() ? { path, mode: st.mode & 0o777, mtimeMs: st.mtimeMs } : null
    }),
  )
  const present = found.filter((f) => f !== null)
  if (!present.length) return []
  // Each hooks file's text: '' when it is missing, null when it cannot be read (and may name any of them).
  const texts = await Promise.all(hooksFiles.map((file) => readFile(file, 'utf8').catch((err: unknown) => (isMissing(err) ? '' : null))))
  if (texts.includes(null)) return []
  // In a hooks file a path is inside a JSON string.
  const inJson = (path: string) => spellings(path).map((s) => JSON.stringify(s).slice(1, -1))
  const unnamed = present.filter((f) => !texts.some((text) => inJson(f.path).some((s) => text!.includes(s))))
  if (!unnamed.length) return []
  const marked = await Promise.all(
    unnamed.map(async (f) => {
      if (f.mode === MARK_MODE) return { path: f.path, since: f.mtimeMs }
      // The date first: the mode is what says the date is a mark.
      await utimes(f.path, now / 1000, now / 1000)
      await chmod(f.path, MARK_MODE)
      return { path: f.path, since: now }
    }),
  )
  const processes = await listProcesses()
  const removed: string[] = []
  for (const { path, since } of marked) {
    const named = spellings(path)
    if (processes.some((p) => named.some((s) => p.command.includes(s)) || (LOADER.test(p.command) && p.startedAt < since))) continue
    await rm(path, { force: true })
    removed.push(path)
  }
  return removed
}
