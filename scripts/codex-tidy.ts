/**
 * `pnpm codex:tidy`: archives the Codex threads Orbit's own checks left in the Codex app (see codex-tidy/tidy.ts). Runs on
 * its own app-server through the bundled codex. `worktree.mjs ship` runs it after every merge.
 */
import { spawn } from 'node:child_process'
import { CodexAdapter } from '../src/main/providers/codex/adapter.ts'
import { tidyCodexThreads } from './codex-tidy/tidy.ts'

/** Under ship's own 120 s limit, so a hung app-server is stopped here rather than left running when ship gives up. */
const GIVE_UP_MS = 90_000

// Its own app-server child, which ends with the script: never Orbit's long-lived server, which this would otherwise
// start (and leave running) when Orbit is closed, or restart under a running Orbit after a codex update.
// Tidying starts no turn, so it injects no skills: a call would be a bug, said rather than served.
const codex = new CodexAdapter({
  spawn: (bin, args) => spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }),
  injectSkills: async (folder) => {
    throw new Error(`codex tidy injects no skills (asked for ${folder})`)
  },
})
const giveUp = setTimeout(() => {
  console.error(`codex tidy: no answer from codex within ${GIVE_UP_MS / 1000} s, giving up`)
  codex.dispose()
  process.exit(1)
}, GIVE_UP_MS)
try {
  const { archived, failed } = await tidyCodexThreads(codex)
  for (const t of archived) console.log(`archived ${t.id} (${t.originator}, ${t.cwd})`)
  for (const { thread, error } of failed) console.error(`could not archive ${thread.id} (${thread.cwd}): ${error}`)
  console.log(`codex tidy: ${archived.length} check thread(s) archived${failed.length ? `, ${failed.length} failed` : ''}`)
  if (failed.length) process.exitCode = 1
} finally {
  clearTimeout(giveUp)
  codex.dispose()
}
