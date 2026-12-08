import { homedir } from 'node:os'
import { join } from 'node:path'
import { subdirs } from '../fsErrors'

/**
 * Where the Claude app keeps Cowork's local sessions: $CLAUDE_COWORK_SESSIONS_DIR, else its Application Support
 * folder. Laid out like the desktop app's Claude Code sessions (`<account>/<org>/local_<id>.json` beside
 * `scheduled-tasks.json`), plus each session's own folder (coworkSessionFolder) holding its transcript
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
 * Agent sessions sit one folder down, in `<account>/<org>/agent/`, and are otherwise laid out like the rest (Claude.app
 * 18.35363, getSessionParentDir: sessionType "agent").
 */
export const COWORK_AGENT_FOLDER = 'agent'

/**
 * The name of a session's own folder among `names` (its parent's entries: its org folder, or the org's agent folder),
 * as the Claude app picks it: `local_<uuid>` when an entry has that name (sessions made before late 2026), else the
 * uuid's first 8 hex digits when that is there (the short name the app gives every new session, Claude.app 18.35363
 * Fqn/Pqn), else `local_<uuid>` (none yet; a later read finds it once the app makes it).
 */
export function coworkSessionFolder(names: ReadonlySet<string>, desktopSessionId: string): string {
  const short = COWORK_SHORT_ID_RE.exec(desktopSessionId)?.[1]
  return !names.has(desktopSessionId) && short && names.has(short) ? short : desktopSessionId
}

/** The ids the Claude app gives a short folder: `local_` and a full lowercase uuid, whose first 8 digits name it. */
const COWORK_SHORT_ID_RE = /^local_([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The writes under the Cowork sessions folder that mean its sessions changed, by path relative to it: a session's record
 * (`<account>/<org>/[agent/]local_<id>.json`), the scheduled tasks (`<account>/<org>/scheduled-tasks.json`), and a
 * transcript (`<account>/<org>/[agent/]<local_<id> or its 8-digit short name>/.claude/projects/.../*.jsonl`). Never its
 * backups, uploads, outputs, todos, audit log or plugins.
 */
const COWORK_SESSION_WRITE_RE =
  /^[^/]+\/[^/]+\/(?:scheduled-tasks\.json|(?:agent\/)?(?:local_[\w-]+\.json|(?:local_[\w-]+|[0-9a-f]{8})\/\.claude\/projects\/.+\.jsonl))$/

export const isCoworkSessionWrite = (relativePath: string): boolean => COWORK_SESSION_WRITE_RE.test(relativePath)

/** The Claude app's own id for a session (`local_<id>`), Cowork's or the desktop app's: never anything with a path character. */
export const LOCAL_SESSION_ID_RE = /^local_[\w-]+$/

/** The link that opens a Cowork session (`local_...`) in the Claude app. */
export const coworkLink = (desktopSessionId: string): string => `claude://cowork/${encodeURIComponent(desktopSessionId)}`

/** The link that opens Cowork's scheduled tasks in the Claude app. */
export const COWORK_TASKS_LINK = 'claude://cowork/tasks'

/** The root a Cowork session's VM ran it in (its transcript's cwd), from the VM process name. */
export const coworkVmRoot = (vmProcessName: string): string => `/sessions/${vmProcessName}`
