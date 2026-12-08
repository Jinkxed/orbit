import { homedir } from 'node:os'
import { join } from 'node:path'
import { subdirs } from '../fsErrors'

/**
 * Where the Claude app keeps Cowork's local sessions: $CLAUDE_COWORK_SESSIONS_DIR, else its Application Support
 * folder. Laid out like the desktop app's Claude Code sessions (`<account>/<org>/local_<id>.json` beside
 * `scheduled-tasks.json`), plus each session's own folder `<account>/<org>/local_<id>/` holding its transcript
 * (`.claude/projects/-sessions-<vm>/<cliSessionId>.jsonl`), `outputs/` and `uploads/`, and `cowork_plugins/`.
 */
export function coworkSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CLAUDE_COWORK_SESSIONS_DIR'] || join(homedir(), 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions')
}

/**
 * Every `<account>/<org>` folder under `root`, a Claude app sessions folder (Cowork's, or the desktop app's, laid out the
 * same way); none when it is missing. Any other failure throws.
 */
export async function coworkOrgDirs(root: string): Promise<string[]> {
  return (await Promise.all((await subdirs(root)).map(subdirs))).flat()
}

/**
 * The writes under the Cowork sessions folder that mean its sessions changed, by path relative to it: a session's record
 * (`<account>/<org>/local_<id>.json`), the scheduled tasks (`<account>/<org>/scheduled-tasks.json`), and a transcript
 * (`<account>/<org>/local_<id>/.claude/projects/.../*.jsonl`). Never its backups, uploads, outputs, todos, audit log or
 * plugins.
 */
const COWORK_SESSION_WRITE_RE = /^[^/]+\/[^/]+\/(?:local_[\w-]+\.json|scheduled-tasks\.json|local_[\w-]+\/\.claude\/projects\/.+\.jsonl)$/

export const isCoworkSessionWrite = (relativePath: string): boolean => COWORK_SESSION_WRITE_RE.test(relativePath)

/** The Claude app's own id for a session (`local_<id>`), Cowork's or the desktop app's: never anything with a path character. */
export const LOCAL_SESSION_ID_RE = /^local_[\w-]+$/

/** The link that opens a Cowork session (`local_...`) in the Claude app. */
export const coworkLink = (desktopSessionId: string): string => `claude://cowork/${encodeURIComponent(desktopSessionId)}`

/** The link that opens Cowork's scheduled tasks in the Claude app. */
export const COWORK_TASKS_LINK = 'claude://cowork/tasks'

/** The root a Cowork session's VM ran it in (its transcript's cwd), from the VM process name. */
export const coworkVmRoot = (vmProcessName: string): string => `/sessions/${vmProcessName}`
