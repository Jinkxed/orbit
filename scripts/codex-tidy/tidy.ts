/**
 * Archives the Codex threads Orbit's own checks leave in Chad's real Codex app: unarchived threads Orbit's tooling
 * started in a system temp folder. Real work never runs in a temp folder (goal folders, the For You folder and outside
 * sessions all live elsewhere), so this never touches a session Chad would look for. Archived threads stay restorable
 * from the Codex app's archived list.
 */
import { errorMessage } from '../../src/shared/errors.ts'
import { CODEX_CLIENT_NAME, type CodexAdapter } from '../../src/main/providers/codex/adapter.ts'
import { codexThreadPages, type CodexCaller } from '../../src/main/outside/sources/codex.ts'
import { inTempFolder, tempRoots } from '../../src/main/outside/suggest.ts'
import type { Thread } from '../../src/main/providers/codex/protocol/v2/Thread.ts'

/**
 * The clientInfo names Orbit's tooling starts Codex threads under: the app and its live tests, acceptance's own
 * connections and its outside threads, voice acceptance, and the feasibility probes (docs/feasibility.md).
 */
export const TIDY_ORIGINATORS = [CODEX_CLIENT_NAME, 'orbit-acceptance', 'acceptance', 'orbit-voice-acceptance', 'orbit-probe', 'cockpit-probe']

/**
 * Whether Orbit's tooling started this thread in a temp folder: a check's leftover, never Chad's work. A thread with
 * no folder is never one (an empty path would resolve to this process's own folder).
 */
export function isCheckThread(t: Pick<Thread, 'originator' | 'cwd'>, roots: string[] = tempRoots()): boolean {
  return t.originator !== null && TIDY_ORIGINATORS.includes(t.originator) && t.cwd !== '' && inTempFolder(t.cwd, roots)
}

export type TidyCaller = CodexCaller & Pick<CodexAdapter, 'archive'>
type Failure = { thread: Thread; error: string }

/**
 * Lists every unarchived thread from Codex's index (thread/list leaves archived ones out; the index alone is enough
 * for an originator and a folder), then archives the check threads among them. One failed archive is reported and the
 * rest still go.
 */
export async function tidyCodexThreads(codex: TidyCaller, roots: string[] = tempRoots()): Promise<{ archived: Thread[]; failed: Failure[] }> {
  const found: Thread[] = []
  for await (const page of codexThreadPages(codex, { limit: 100, useStateDbOnly: true })) found.push(...page.filter((t) => isCheckThread(t, roots)))
  const archived: Thread[] = []
  const failed: Failure[] = []
  for (const thread of found) {
    try {
      await codex.archive(thread.id)
      archived.push(thread)
    } catch (err) {
      failed.push({ thread, error: errorMessage(err) })
    }
  }
  return { archived, failed }
}
