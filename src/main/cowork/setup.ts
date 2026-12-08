import { cp, readdir, readFile, rename, rm, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { CoworkItem, CoworkResults, CoworkSetup, CoworkStepResult } from '../../shared/cowork'
import { errorMessage } from '../../shared/errors'
import { isRecord, trimmedText } from '../../shared/guards'
import { writeFileAtomic } from '../fsAtomic'
import { exists, isMissing, statOf } from '../fsErrors'
import { parseJsonObject } from '../jsonl'
import { ps } from '../outside/liveness'
import { claudeDesktopSessionsDir } from '../outside/sources/claude'
import { isInside } from '../paths'
import { claudeConfigDir } from '../providers/claude/configDir'
import type { Ran } from '../shell'
import { frontmatter } from '../skills/discover'
import { COWORK_AGENT_FOLDER, coworkOrgDirs, coworkSessionsDir, LOCAL_SESSION_ID_RE } from './paths'

const TASKS_FILE = 'scheduled-tasks.json'
const PLUGINS_FILE = 'installed_plugins.json'
const MARKETPLACES_FILE = 'known_marketplaces.json'
/** The folder under Orbit's data root that holds copies of Cowork's local marketplaces (uploaded plugins). */
const COWORK_MARKETPLACES_FOLDER = 'cowork-marketplaces'
export const CLAUDE_RUNNING_REFUSAL = 'Quit the Claude app to move scheduled tasks'

/** One `<account>/<org>` folder under the Cowork sessions folder. */
interface Org {
  /** `<account>/<org>`, the same relative path the desktop app's Claude Code sessions folder uses. */
  rel: string
  dir: string
}

/** A JSON file read whole; null when it is missing. Throws, naming the file, when it is not JSON. */
async function readJson(path: string, label: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if (isMissing(err)) return null
    throw new Error(`${label} could not be read (${errorMessage(err)})`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} is not valid JSON`)
  }
}

/** Every `<account>/<org>` folder under the Cowork sessions folder; none when it does not exist. */
async function coworkOrgs(env: NodeJS.ProcessEnv): Promise<Org[]> {
  const root = coworkSessionsDir(env)
  return (await coworkOrgDirs(root)).map((dir) => ({ rel: relative(root, dir), dir }))
}

/** Whether an org folder holds anything Cowork leaves: a session record (its own or in its agent folder), its tasks file or its plugins folder. */
async function hasCoworkData(org: Org): Promise<boolean> {
  const isRecord = (n: string) => n.endsWith('.json') && LOCAL_SESSION_ID_RE.test(n.slice(0, -'.json'.length))
  const names = await readdir(org.dir).catch(() => [] as string[])
  if (names.some((n) => n === TASKS_FILE || n === 'cowork_plugins' || isRecord(n))) return true
  return names.includes(COWORK_AGENT_FOLDER) && (await readdir(join(org.dir, COWORK_AGENT_FOLDER)).catch(() => [] as string[])).some(isRecord)
}

// ---- plugins ----

/**
 * A v2 installed_plugins.json's plugin ids (`name@marketplace`); none when the file is missing. `userOnly`: only the
 * plugins with an installation for the user (scope 'user'), not those installed for one project alone.
 */
async function installedPluginIds(path: string, label: string, userOnly = false): Promise<string[]> {
  const raw = await readJson(path, label)
  if (raw === null) return []
  if (!isRecord(raw) || !isRecord(raw['plugins'])) throw new Error(`${label} has no plugins map`)
  const forUser = (entries: unknown): boolean => Array.isArray(entries) && entries.some((e) => isRecord(e) && e['scope'] === 'user')
  return Object.entries(raw['plugins'])
    .filter(([id, entries]) => marketplaceOf(id) !== null && (!userOnly || forUser(entries)))
    .map(([id]) => id)
}

/** A known_marketplaces.json by marketplace name: each entry's `source` object; none when the file is missing. */
async function knownMarketplaces(path: string, label: string): Promise<Map<string, Record<string, unknown>>> {
  const raw = await readJson(path, label)
  const out = new Map<string, Record<string, unknown>>()
  if (raw === null) return out
  if (!isRecord(raw)) throw new Error(`${label} is not a map of marketplaces`)
  for (const [name, entry] of Object.entries(raw)) out.set(name, isRecord(entry) && isRecord(entry['source']) ? entry['source'] : {})
  return out
}

/** The marketplace of a plugin id (`name@marketplace`); null when the id is not that shape. */
function marketplaceOf(id: string): string | null {
  const at = id.lastIndexOf('@')
  return at > 0 && at < id.length - 1 ? id.slice(at + 1) : null
}

const coworkPluginsDir = (org: Org): string => join(org.dir, 'cowork_plugins')
const claudePluginsDir = (env: NodeJS.ProcessEnv): string => join(claudeConfigDir(env), 'plugins')

/**
 * Cowork's plugins and marketplaces across every org (the first org naming one wins), and Claude Code's (its plugins:
 * those installed for the user). A Cowork org whose files cannot be read is left out, its message in `unreadable` by
 * its org; Claude Code's files that cannot be read throw.
 */
async function readPlugins(env: NodeJS.ProcessEnv, orgs: Org[]) {
  const unreadable: { org: string; message: string }[] = []
  const [perOrg, code, codeMarkets] = await Promise.all([
    Promise.all(
      orgs.map((org) =>
        Promise.all([
          installedPluginIds(join(coworkPluginsDir(org), PLUGINS_FILE), `Cowork's ${PLUGINS_FILE}`),
          knownMarketplaces(join(coworkPluginsDir(org), MARKETPLACES_FILE), `Cowork's ${MARKETPLACES_FILE}`),
        ]).catch((err: unknown) => {
          unreadable.push({ org: org.rel, message: errorMessage(err) })
          return null
        }),
      ),
    ),
    installedPluginIds(join(claudePluginsDir(env), PLUGINS_FILE), `Claude Code's ${PLUGINS_FILE}`, true).then((ids) => new Set(ids)),
    knownMarketplaces(join(claudePluginsDir(env), MARKETPLACES_FILE), `Claude Code's ${MARKETPLACES_FILE}`),
  ])
  const cowork = new Set<string>()
  const coworkMarkets = new Map<string, Record<string, unknown>>()
  for (const [ids, markets] of perOrg.filter((o) => o !== null)) {
    for (const id of ids) cowork.add(id)
    for (const [name, source] of markets) if (!coworkMarkets.has(name)) coworkMarkets.set(name, source)
  }
  return { cowork: [...cowork], coworkMarkets, code, codeMarkets, unreadable }
}

// ---- tasks ----

/** A scheduled-tasks.json as the app writes it: an object whose `scheduledTasks` is a list; other fields kept as they are. */
type TasksDoc = Record<string, unknown> & { scheduledTasks: Record<string, unknown>[] }

/** A scheduled-tasks.json read whole, every field kept, to move tasks; null when it is missing. Throws when it is not that shape. */
async function readTasksDoc(path: string, label: string): Promise<TasksDoc | null> {
  const raw = await readJson(path, label)
  if (raw === null) return null
  if (!isRecord(raw) || !Array.isArray(raw['scheduledTasks'])) throw new Error(`${label} has no list of scheduled tasks`)
  for (const t of raw['scheduledTasks']) {
    if (!isRecord(t) || !trimmedText(t['id'])) throw new Error(`a task in ${label} has no id`)
  }
  return raw as TasksDoc
}

/** Where the desktop app's Claude Code keeps the scheduled tasks of the org a Cowork `<account>/<org>` folder is. */
const codeTasksPath = (env: NodeJS.ProcessEnv, rel: string): string => join(claudeDesktopSessionsDir(env), rel, TASKS_FILE)
const taskId = (t: Record<string, unknown>): string => (t['id'] as string).trim()

/** A task's name: its display name, else its SKILL.md's front matter name or description, else its id. */
async function taskName(task: Record<string, unknown>): Promise<string> {
  const display = trimmedText(task['displayName'])
  if (display) return display
  const file = trimmedText(task['filePath'])
  const text = file ? await readFile(file, 'utf8').catch(() => '') : ''
  const fields = frontmatter(text)
  return trimmedText(fields['name']) ?? trimmedText(fields['description']) ?? taskId(task)
}

/** Where a moved task's SKILL.md goes: Claude Code's own scheduled-tasks folder, where its own tasks live too. */
const skillPathOf = (env: NodeJS.ProcessEnv, id: string): string => join(claudeConfigDir(env), 'scheduled-tasks', id, 'SKILL.md')

/**
 * Whether a move of `task` stopped before its Cowork copy was turned off, so both run: Orbit's record of moving it (the
 * same id in the same org) is still pending, Claude Code's task of its id is the one the move wrote (its SKILL.md
 * path), and the Cowork copy is still on. Claude Code's own task of the same id, which Orbit never moved, is never this,
 * nor is a finished move whose Cowork copy the user turned back on.
 */
function moveUnfinished(env: NodeJS.ProcessEnv, task: Record<string, unknown>, code: Record<string, unknown> | undefined, record: MoveRecord | undefined): boolean {
  return record?.pending === true && task['enabled'] === true && code?.['filePath'] === skillPathOf(env, taskId(task))
}

// ---- move records ----

/** The file in Orbit's data root recording each task Orbit moved: only a pending one may have its move finished. */
const MOVES_FILE = 'cowork-moves.json'

interface MoveRecord {
  id: string
  /** The task's `<account>/<org>`. */
  org: string
  at: number
  /** Its Cowork copy is still to be turned off; left out once it is (or when it was off already). */
  pending?: true
}

const moveKey = (org: string, id: string): string => `${org}\n${id}`

/** Orbit's move records by moveKey; none when the file is missing. Throws when it is not JSON or not that shape. */
async function readMoves(orbitHome: string): Promise<Map<string, MoveRecord>> {
  const raw = await readJson(join(orbitHome, MOVES_FILE), `Orbit's ${MOVES_FILE}`)
  const out = new Map<string, MoveRecord>()
  if (raw === null) return out
  if (!isRecord(raw) || !Array.isArray(raw['moves'])) throw new Error(`Orbit's ${MOVES_FILE} has no list of moves`)
  for (const m of raw['moves']) {
    if (isRecord(m) && typeof m['id'] === 'string' && typeof m['org'] === 'string') {
      out.set(moveKey(m['org'], m['id']), { id: m['id'], org: m['org'], at: typeof m['at'] === 'number' ? m['at'] : 0, ...(m['pending'] === true ? { pending: true } : {}) })
    }
  }
  return out
}

const writeMoves = (orbitHome: string, moves: Map<string, MoveRecord>): Promise<void> =>
  writeFileAtomic(join(orbitHome, MOVES_FILE), `${JSON.stringify({ moves: [...moves.values()] }, null, 2)}\n`, 0o600)

// ---- reading ----

/**
 * Cowork's scheduled tasks across every org (the first org naming an id wins), each marked with whether the desktop
 * app's Claude Code scheduler in the same `<account>/<org>` has a task with its id; a task whose move stopped before
 * its Cowork copy was turned off (moveUnfinished) is not, so its move can be finished. An org whose files cannot be
 * read gives its message in `errors`, named by the org, and is left out.
 */
async function readTasks(env: NodeJS.ProcessEnv, orgs: Org[], moves: Map<string, MoveRecord>, errors: string[]): Promise<CoworkItem[]> {
  const perOrg = await Promise.all(
    orgs.map(async (org) => {
      try {
        const [cowork, code] = await Promise.all([
          readTasksDoc(join(org.dir, TASKS_FILE), `Cowork's ${TASKS_FILE}`),
          readTasksDoc(codeTasksPath(env, org.rel), `Claude Code's ${TASKS_FILE}`),
        ])
        const codeById = new Map((code?.scheduledTasks ?? []).map((t) => [taskId(t), t]))
        return (cowork?.scheduledTasks ?? []).map((t): CoworkItem => {
          const id = taskId(t)
          const inCode = codeById.get(id)
          return { id, inClaudeCode: inCode !== undefined && !moveUnfinished(env, t, inCode, moves.get(moveKey(org.rel, id))) }
        })
      } catch (err) {
        errors.push(`${org.rel}: ${errorMessage(err)}`)
        return []
      }
    }),
  )
  const byId = new Map<string, CoworkItem>()
  for (const task of perOrg.flat()) if (!byId.has(task.id)) byId.set(task.id, task)
  return [...byId.values()]
}

/**
 * What Cowork set up on this Mac (every `<account>/<org>` under the Cowork sessions folder): its installed plugins and
 * its scheduled tasks, each marked with whether Claude Code has it (the CLI's installed_plugins.json, installed for the
 * user; the desktop app's Claude Code scheduled-tasks.json in the same `<account>/<org>`). No Cowork folder, or nothing
 * Cowork left in it, is found: false. Each part is read apart: a file that is not JSON, or not its expected shape, gives
 * an error (named by its org) and leaves out only what it holds; Claude Code's plugin files leave out every plugin.
 * `orbitHome` is Orbit's data root, which records the tasks Orbit moved.
 */
export async function readCoworkSetup(orbitHome: string, env: NodeJS.ProcessEnv = process.env): Promise<CoworkSetup> {
  const orgs = await coworkOrgs(env)
  if (!(await Promise.all(orgs.map(hasCoworkData))).some(Boolean)) return { found: false, plugins: [], tasks: [], errors: [] }
  const pluginErrors: string[] = []
  const taskErrors: string[] = []
  const [plugins, tasks] = await Promise.all([
    readPlugins(env, orgs).then(
      ({ cowork, code, unreadable }) => {
        pluginErrors.push(...unreadable.map((u) => `${u.org}: ${u.message}`))
        return cowork.map((id): CoworkItem => ({ id, inClaudeCode: code.has(id) }))
      },
      (err: unknown) => (pluginErrors.push(errorMessage(err)), []),
    ),
    readMoves(orbitHome).then(
      (moves) => readTasks(env, orgs, moves, taskErrors),
      (err: unknown) => (taskErrors.push(errorMessage(err)), []),
    ),
  ])
  return { found: true, plugins, tasks, errors: [...pluginErrors, ...taskErrors] }
}

// ---- plugin import ----

/** Runs the claude CLI with `args` (an argument list, never a shell string) to its end (install/agents.ts runClaude). */
export type ClaudeRunner = (args: string[]) => Promise<Ran>

export interface ImportPluginsDeps {
  env?: NodeJS.ProcessEnv
  /** Orbit's data root (orbitHome()), where local marketplaces are copied. */
  orbitHome: string
  runClaude: ClaudeRunner
  /** The import's Stop, which runClaude's runs end on: a run ended without an exit code then reads as Stopped. */
  stop?: AbortSignal
}

const FAILED_OUTCOMES = new Set(['failed', 'refused', 'error', 'cancelled'])

const outputLines = (run: Ran): string[] => run.output.split('\n').map((l) => l.trim()).filter(Boolean)

/** The last line that is a JSON object: what `--json` prints last. */
const lastJson = (lines: string[]): Record<string, unknown> | undefined => lines.map((l) => parseJsonObject<unknown>(l)).findLast(isRecord)

/**
 * The marketplace-declared command a `claude plugin install --json` run refused to run unconfirmed (its `shownCommand`:
 * a plugin installed by running a command, or fetched through one); null when it showed none.
 */
function shownCommand(run: Ran): string | null {
  const shown = lastJson(outputLines(run))?.['shownCommand']
  if (!isRecord(shown)) return null
  const command = shown['command']
  return trimmedText(Array.isArray(command) ? command.filter((c) => typeof c === 'string').join(' ') : command) ?? 'a command'
}

/** Why a plugin that runs a command to install is left to Chad: Orbit never accepts that command for him. */
export const commandPluginMessage = (id: string, command: string): string =>
  `Installing it runs ${command}. To allow that, install it in Claude Code with /plugin install ${id}`

/**
 * A `claude ... --json` run as a step result: a non-zero exit (or none), or a failure outcome, fails with its message
 * (else its output's last line that is not JSON). `stopped`: its Stop was used (Orbit quitting), so a run with no exit
 * code is Stopped; without it, one a signal ended is a crash, reported by its output.
 */
export function cliStep(id: string, run: Ran, stopped = false): CoworkStepResult {
  if (stopped && run.code === null) return { id, outcome: 'failed', message: 'Stopped' }
  const lines = outputLines(run)
  const json = lastJson(lines)
  const outcome = trimmedText(json?.['outcome'])
  const message = trimmedText(json?.['message'])
  if (run.code !== 0 || (outcome !== null && FAILED_OUTCOMES.has(outcome))) {
    const lastLine = lines.findLast((l) => parseJsonObject(l) === null) ?? null
    const fallback = run.code === null ? 'claude ended without an exit code' : `claude exited with code ${run.code}`
    return { id, outcome: 'failed', message: message ?? lastLine ?? fallback }
  }
  const already = outcome !== null && (/already/i.test(outcome) || outcome === 'up_to_date')
  return { id, outcome: already ? 'already' : 'done', message: message ?? (already ? 'Already in Claude Code' : 'Done') }
}

/**
 * A Cowork marketplace that is a local folder inside the Claude app's data (uploaded plugins): that folder, and where
 * Orbit keeps its copy (the app may remove the folder); `to` is null when the name cannot be a folder name. Null for
 * any other source.
 */
function appFolderMarketplace(name: string, source: Record<string, unknown>, env: NodeJS.ProcessEnv, orbitHome: string): { from: string; to: string | null } | null {
  const path = trimmedText(source['path'])
  if (trimmedText(source['source']) !== 'directory' || !path || !isInside(dirname(coworkSessionsDir(env)), path)) return null
  const safe = /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
  return { from: path, to: safe ? join(orbitHome, COWORK_MARKETPLACES_FOLDER, name) : null }
}

/**
 * Replaces Orbit's copy `to` with a new copy of `from`, never leaving `to` half made or gone: the copy is made beside it
 * (`~new`, a name no marketplace has), then swapped in, the old copy set aside (`~old`) and removed after; a failure
 * puts the old copy back and throws. False, with `to` untouched, when `from` is gone.
 */
async function replaceCopy(from: string, to: string): Promise<boolean> {
  const staging = `${to}~new`
  const aside = `${to}~old`
  // A swap a crash cut short left the old copy aside: put it back first, before anything can return, so the copy Claude
  // Code is registered at is never left missing (even when the Claude app has since removed its own folder).
  if (!(await exists(to)) && (await exists(aside))) await rename(aside, to)
  if (!(await exists(from))) return false
  await rm(staging, { recursive: true, force: true })
  await rm(aside, { recursive: true, force: true })
  try {
    await cp(from, staging, { recursive: true, dereference: false, errorOnExist: false })
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  const had = await exists(to)
  if (had) await rename(to, aside)
  try {
    await rename(staging, to)
  } catch (err) {
    if (had) await rename(aside, to)
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  // The swap took; an old copy that cannot be removed now is removed by the next refresh.
  if (had) await rm(aside, { recursive: true, force: true }).catch(() => {})
  return true
}

/**
 * What `claude plugin marketplace add` takes for a known_marketplaces.json source: a GitHub repo as `owner/repo`, a git
 * or other URL as is, a local folder or file as its path. A folder inside the Claude app's data is copied to Orbit's
 * data root first (appFolderMarketplace), and that copy is added. Throws for a source it cannot express.
 */
async function marketplaceArg(name: string, source: Record<string, unknown>, env: NodeJS.ProcessEnv, orbitHome: string): Promise<string> {
  const appFolder = appFolderMarketplace(name, source, env, orbitHome)
  if (appFolder) {
    if (appFolder.to === null) throw new Error(`Marketplace name ${JSON.stringify(name)} cannot be a folder name`)
    if (!(await replaceCopy(appFolder.from, appFolder.to))) throw new Error(`Its folder in the Claude app is gone (${appFolder.from})`)
    return appFolder.to
  }
  const kind = trimmedText(source['source'])
  const arg =
    kind === 'github' ? trimmedText(source['repo']) : kind === 'git' || kind === 'url' ? trimmedText(source['url']) : kind === 'directory' || kind === 'file' ? trimmedText(source['path']) : null
  if (arg) return arg
  throw new Error(`Cowork names no source Claude Code can add for marketplace ${name}`)
}

/**
 * How one Cowork marketplace is brought before its plugins install, as a claude argument list, or null for none: one
 * Claude Code does not know is added; one it knows from Orbit's copy of an app folder (an earlier import added it) has
 * that copy refreshed from the app's folder (replaceCopy; kept as it is when that folder is gone), then updated, so
 * plugins uploaded since install too, when one of its plugins is still to install. Any other marketplace Claude Code
 * knows is left as it is.
 */
async function marketplaceStep(
  name: string,
  source: Record<string, unknown>,
  known: Record<string, unknown> | undefined,
  wanted: boolean,
  { env, orbitHome }: { env: NodeJS.ProcessEnv; orbitHome: string },
): Promise<string[] | null> {
  if (!known) return ['plugin', 'marketplace', 'add', '--json', '--', await marketplaceArg(name, source, env, orbitHome)]
  const appFolder = appFolderMarketplace(name, source, env, orbitHome)
  if (!wanted || !appFolder?.to || trimmedText(known['path']) !== appFolder.to) return null
  // The app's folder gone: Orbit's copy, which Claude Code has registered, stays as it is.
  if (!(await replaceCopy(appFolder.from, appFolder.to))) return null
  return ['plugin', 'marketplace', 'update', '--json', '--', name]
}

/**
 * Brings Cowork's plugins into Claude Code, one CLI run at a time (each writes the same settings): every Cowork
 * marketplace Claude Code does not know is added (`claude plugin marketplace add --json -- <source>`), and one it knows
 * from Orbit's copy is refreshed (marketplaceStep), then every Cowork plugin it has not installed for the user is
 * installed for the user (`claude plugin install <id> -s user --json`). Results come per marketplace added or refreshed
 * (id: its name) and per plugin (id: `name@marketplace`); a plugin whose marketplace could not be added fails with that
 * marketplace's message, without a run; an org whose plugin files cannot be read fails (id: its `<account>/<org>`)
 * and every other org's plugins still come. A plugin that installs by running a command its marketplace declares is never
 * accepted here (no `-y`): the CLI refuses it without a terminal, and it fails naming that command
 * (commandPluginMessage), for Chad to install in Claude Code himself.
 */
export async function importCoworkPlugins({ env = process.env, orbitHome, runClaude, stop }: ImportPluginsDeps): Promise<CoworkResults> {
  const { cowork, coworkMarkets, code, codeMarkets, unreadable } = await readPlugins(env, await coworkOrgs(env))
  const results: CoworkResults = unreadable.map(({ org, message }) => ({ id: org, outcome: 'failed', message }))
  const marketFailed = new Map<string, string>()
  const stopped = (): boolean => stop?.aborted === true
  for (const [name, source] of coworkMarkets) {
    const wanted = cowork.some((id) => marketplaceOf(id) === name && !code.has(id))
    let step: CoworkStepResult
    try {
      const args = await marketplaceStep(name, source, codeMarkets.get(name), wanted, { env, orbitHome })
      if (!args) continue
      step = cliStep(name, await runClaude(args), stopped())
    } catch (err) {
      step = { id: name, outcome: 'failed', message: errorMessage(err) }
    }
    results.push(step)
    if (step.outcome === 'failed') marketFailed.set(name, step.message)
  }
  for (const id of cowork) {
    const marketplace = marketplaceOf(id)!
    if (code.has(id)) {
      results.push({ id, outcome: 'already', message: 'Already installed in Claude Code' })
      continue
    }
    const failedMarket = marketFailed.get(marketplace)
    if (failedMarket !== undefined) {
      results.push({ id, outcome: 'failed', message: `Its marketplace ${marketplace} could not be added: ${failedMarket}` })
      continue
    }
    if (!coworkMarkets.has(marketplace) && !codeMarkets.has(marketplace)) {
      results.push({ id, outcome: 'failed', message: `Cowork does not say where marketplace ${marketplace} comes from` })
      continue
    }
    try {
      const ran = await runClaude(['plugin', 'install', id, '-s', 'user', '--json'])
      const step = cliStep(id, ran, stopped())
      const command = step.outcome === 'failed' ? shownCommand(ran) : null
      results.push(command !== null ? { ...step, message: commandPluginMessage(id, command) } : step)
    } catch (err) {
      results.push({ id, outcome: 'failed', message: errorMessage(err) })
    }
  }
  return results
}


// ---- task move ----

export interface MoveTasksDeps {
  env?: NodeJS.ProcessEnv
  /** Orbit's data root (orbitHome()), where the tasks Orbit moved are recorded (MOVES_FILE). */
  orbitHome: string
  /** Whether the Claude app is running now (claudeAppRunning). */
  claudeRunning: () => Promise<boolean>
  /** Makes a new Scratch folder and answers its path (sessions.ts newScratchFolder). */
  newScratchFolder: () => string
  now?: () => number
}

/** The Claude app's own executable, as `ps -o comm` names it: Claude.app wherever it is installed. */
const CLAUDE_APP_EXE = /\/Claude\.app\/Contents\/MacOS\/Claude$/

/**
 * Whether the Claude app is running: a process whose executable is Claude.app's own. `readPs` answers `ps -axo comm=`
 * (Apple's, one start), or null when ps could not run.
 */
export async function claudeAppRunning(readPs: () => Promise<string | null> = () => ps(['-axo', 'comm='])): Promise<boolean> {
  const out = await readPs()
  if (out === null) throw new Error('Could not tell whether the Claude app is running')
  return out.split('\n').some((line) => CLAUDE_APP_EXE.test(line.trim()))
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The scheduled-tasks.json text the app writes: two-space JSON. */
const tasksText = (doc: TasksDoc): string => `${JSON.stringify(doc, null, 2)}\n`

/** Why a task runs in both apps: Claude Code's write took, turning its Cowork copy off did not. */
const runsInBothMessage = (err: unknown): string =>
  `In Claude Code now, but its Cowork copy could not be turned off (${errorMessage(err)}), so it runs in both until the move is finished: move scheduled tasks again`

/**
 * Moves Cowork's scheduled tasks to the desktop app's Claude Code scheduler, refused while the Claude app runs (it
 * rewrites these files from memory). Per `<account>/<org>`, for each Cowork task Claude Code's file there lacks: its
 * SKILL.md copied to `<claude config>/scheduled-tasks/<id>/SKILL.md`, the move recorded in Orbit's data root
 * (MOVES_FILE), an entry added to Claude Code's scheduled-tasks.json (made when missing; every other entry and field
 * kept), then the Cowork task turned off so it never runs twice. A task Claude Code already has is left alone
 * ('already'), except one whose move stopped before its Cowork copy was turned off (moveUnfinished: only a move Orbit
 * recorded), which is turned off now. A task with no schedule fails and is never written. Writes are atomic. Each org
 * goes on its own: one whose files cannot be read or written fails (its moved tasks, else one result named by the org),
 * and the other orgs still move.
 */
export async function moveCoworkTasks({ env = process.env, orbitHome, claudeRunning, newScratchFolder, now = Date.now }: MoveTasksDeps): Promise<CoworkResults> {
  if (await claudeRunning()) throw new Error(CLAUDE_RUNNING_REFUSAL)
  const moves = await readMoves(orbitHome)
  const results: CoworkResults = []
  for (const org of await coworkOrgs(env)) {
    const own: CoworkResults = []
    try {
      await moveOrgTasks(org, own, { env, orbitHome, moves, newScratchFolder, now })
      results.push(...own)
    } catch (err) {
      const message = errorMessage(err)
      const moved = own.some((r) => r.outcome === 'done')
      results.push(...own.map((r) => (r.outcome === 'done' ? { ...r, outcome: 'failed' as const, message } : r)))
      if (!moved) results.push({ id: org.rel, outcome: 'failed', message })
    }
  }
  return results
}

/** The first of a task's chosen folders that is an absolute path to a folder that exists; null when none is. */
async function chosenFolder(task: Record<string, unknown>): Promise<string | null> {
  const folders = Array.isArray(task['userSelectedFolders']) ? task['userSelectedFolders'].filter((f): f is string => typeof f === 'string') : []
  for (const f of folders) if (isAbsolute(f) && (await statOf(f).catch(() => null))?.isDirectory()) return f
  return null
}

/**
 * moveCoworkTasks for one org, its results pushed to `results` as they come; throws when its files cannot be read, or
 * Claude Code's cannot be written (the Scratch folders it made then removed, its move records taken back). When only
 * turning the Cowork copies off fails, their results say they run in both until the move is finished.
 */
async function moveOrgTasks(
  org: Org,
  results: CoworkResults,
  {
    env,
    orbitHome,
    moves,
    newScratchFolder,
    now,
  }: { env: NodeJS.ProcessEnv; orbitHome: string; moves: Map<string, MoveRecord>; newScratchFolder: () => string; now: () => number },
): Promise<void> {
  const coworkPath = join(org.dir, TASKS_FILE)
  const cowork = await readTasksDoc(coworkPath, `Cowork's ${TASKS_FILE}`)
  if (!cowork) return
  const codePath = codeTasksPath(env, org.rel)
  const code: TasksDoc = (await readTasksDoc(codePath, `Claude Code's ${TASKS_FILE}`)) ?? { scheduledTasks: [] }
  const codeById = new Map(code.scheduledTasks.map((t) => [taskId(t), t]))
  /** Each task whose Cowork copy is turned off, by id, with its result (changed when the turning off fails). */
  const turnOff = new Map<string, CoworkStepResult>()
  const added: string[] = []
  const scratch: string[] = []
  for (const task of cowork.scheduledTasks) {
    const id = taskId(task)
    const skillPath = skillPathOf(env, id)
    const existing = codeById.get(id)
    if (existing) {
      const unfinished = moveUnfinished(env, task, existing, moves.get(moveKey(org.rel, id)))
      const result: CoworkStepResult = unfinished
        ? { id, outcome: 'done', message: 'Move finished: its Cowork copy is off' }
        : { id, outcome: 'already', message: 'Already in Claude Code' }
      if (unfinished) turnOff.set(id, result)
      results.push(result)
      continue
    }
    try {
      if (!SAFE_ID.test(id)) throw new Error(`Task id ${JSON.stringify(id)} cannot be a folder name`)
      const cronExpression = task['cronExpression'] ?? null
      const fireAt = task['fireAt'] ?? null
      if (cronExpression === null && fireAt === null) throw new Error('It has no schedule')
      const source = trimmedText(task['filePath'])
      if (!source) throw new Error('Cowork names no SKILL.md for it')
      const skill = await readFile(source, 'utf8').catch((err: unknown) => {
        throw new Error(isMissing(err) ? `Its SKILL.md is missing (${source})` : `Its SKILL.md could not be read (${errorMessage(err)})`)
      })
      const present = await readFile(skillPath, 'utf8').catch(() => null)
      if (present !== null && present !== skill) throw new Error(`Claude Code already has a different task file at ${skillPath}`)
      if (present === null) await writeFileAtomic(skillPath, skill, 0o644)
      const name = await taskName(task)
      // A Scratch folder only once nothing before Claude Code's write can fail: that write removes it when it fails.
      let cwd = await chosenFolder(task)
      if (cwd === null) scratch.push((cwd = newScratchFolder()))
      const entry: Record<string, unknown> = {
        id,
        ...(name !== id ? { displayName: name } : {}),
        ...(cronExpression !== null ? { cronExpression } : {}),
        ...(fireAt !== null ? { fireAt } : {}),
        enabled: task['enabled'] === true,
        filePath: skillPath,
        createdAt: now(),
        cwd,
        permissionMode: 'auto',
      }
      code.scheduledTasks.push(entry)
      codeById.set(id, entry)
      added.push(id)
      const result: CoworkStepResult = { id, outcome: 'done', message: `Moved to Claude Code, running in ${cwd}` }
      if (task['enabled'] === true) turnOff.set(id, result)
      results.push(result)
    } catch (err) {
      results.push({ id, outcome: 'failed', message: errorMessage(err) })
    }
  }
  if (added.length > 0) {
    // Recorded before Claude Code's write, pending while its Cowork copy is on, so a move that stops after it can be
    // finished (moveUnfinished).
    for (const id of added) moves.set(moveKey(org.rel, id), { id, org: org.rel, at: now(), ...(turnOff.has(id) ? { pending: true as const } : {}) })
    try {
      await writeMoves(orbitHome, moves)
      await writeFileAtomic(codePath, tasksText(code), 0o600)
    } catch (err) {
      for (const id of added) moves.delete(moveKey(org.rel, id))
      await writeMoves(orbitHome, moves).catch(() => {})
      await Promise.all(scratch.map((dir) => rmdir(dir).catch(() => {})))
      throw err
    }
  }
  if (turnOff.size > 0) {
    const next: TasksDoc = { ...cowork, scheduledTasks: cowork.scheduledTasks.map((t) => (turnOff.has(taskId(t)) ? { ...t, enabled: false } : t)) }
    try {
      await writeFileAtomic(coworkPath, tasksText(next), 0o600)
    } catch (err) {
      for (const result of turnOff.values()) Object.assign(result, { outcome: 'failed', message: runsInBothMessage(err) })
      return
    }
    // Finished: their records stop being pending, so a Cowork copy the user turns back on later stays on.
    const finished = [...turnOff.keys()].map((id) => moves.get(moveKey(org.rel, id))).filter((r): r is MoveRecord => r?.pending === true)
    if (finished.length === 0) return
    for (const record of finished) delete record.pending
    try {
      await writeMoves(orbitHome, moves)
    } catch (err) {
      for (const result of turnOff.values()) result.message += ` (Orbit could not record the move as finished: ${errorMessage(err)})`
    }
  }
}
