/**
 * The command line of a `claude` child Orbit starts: the adapter's for a plain child, a run keeper's for a kept one
 * (keeper.ts builds it itself from its config's typed fields, never taking args from the config), and those typed fields
 * (KeptClaudeChild), which the adapter writes and the keeper and Orbit read back alike. Electron-free.
 */
import { isAbsolute, normalize } from 'node:path'
import { isRecord, isStrings } from '../../../shared/guards'
import { isPermissionProfile, type PermissionProfile } from '../../../shared/types'
import { CALL_LIMIT_S, SESSION_TOOLS_SERVER, sessionToolsFor } from '../../sessionTools/launch'
import type { RunConfig } from '../types'
import { SESSION_ID_RE } from './history'

/** The permission mode a run's child is launched in: a tool-less run's asks for every tool ('manual'). */
function claudePermissionMode(cfg: Pick<RunConfig, 'tools' | 'permissionProfile'>, env: NodeJS.ProcessEnv = process.env): string {
  if (cfg.tools === 'none') return 'manual'
  if (env['ORBIT_FORCE_PROMPTS'] === '1') return 'default'
  return cfg.permissionProfile === 'full' ? 'bypassPermissions' : 'auto'
}

/**
 * What every claude child Orbit starts is given: `model`, and its permission asks in `mode`. A headless child also
 * speaks stream-json both ways and has Orbit answer those asks; the TUI in Orbit's terminal (`interactive`) asks in its
 * own prompts.
 */
const baseArgs = (model: string, mode: string, interactive = false): string[] =>
  interactive
    ? ['--model', model, '--permission-mode', mode]
    : ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', model, '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', '--permission-mode', mode]

/**
 * The command line of a claude child of session `cfg.nativeRef`. Throws when its values break the one rule for them
 * (argsRefusal), which a run keeper applies to its config too.
 */
export function buildClaudeArgs(cfg: RunConfig, opts: ClaudeLaunch, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!cfg.nativeRef) throw new Error('buildClaudeArgs needs a session id in cfg.nativeRef')
  const refused = argsRefusal(cfg.nativeRef, { ...cfg, ...opts })
  if (refused) throw new Error(refused)
  const fork = !opts.resume && cfg.forkFrom !== undefined
  const toolless = cfg.tools === 'none'
  const skillsDir = toolless ? undefined : opts.skillsDir
  // The session's extra folders: working directories beside its folder (a tool-less run names none, RunConfig.extraFolders).
  const extraFolders = cfg.extraFolders ?? []
  const tools = sessionToolsFor(cfg, 'claude')
  // Chrome: a tool-less run never has it, else the run's choice; absent leaves Claude Code's own default (/chrome).
  const chrome = toolless ? false : cfg.chrome
  return [
    ...baseArgs(cfg.model, claudePermissionMode(cfg, env), opts.interactive),
    // A headless child's thinking arrives summarized, for the thread's live headline: the flag the Agent SDK passes for
    // `thinking.display`. From Opus 4.7 the API's default omits it, and its thinking blocks arrive empty.
    ...(opts.interactive ? [] : ['--thinking-display', 'summarized']),
    ...(cfg.effort ? ['--effort', cfg.effort] : []),
    // Always explicit, so a fastMode saved by /fast in a terminal session never makes an Orbit run fast (and costly).
    // Per launch: --settings fast mode applies to this session only and is not saved (code.claude.com/docs/en/fast-mode).
    '--settings',
    JSON.stringify({
      fastMode: cfg.fast === true,
      // The skills folder is a working directory (--add-dir), where edits need no approval and its links lead to the
      // other providers' skills: no edit there, so a skill changes only at its own path, which asks as usual.
      ...(skillsDir ? { permissions: { deny: [`Edit(/${skillsDir}/**)`] } } : {}),
    }),
    // No tools: an empty string disables the built-ins (`claude --help`: --tools ""); safe mode drops hooks, MCP
    // servers, plugins and CLAUDE.md (not --bare, which drops OAuth); strict config loads no MCP server file.
    ...(toolless ? ['--tools', '', '--safe-mode', '--strict-mcp-config'] : []),
    ...(chrome === undefined ? [] : [chrome ? '--chrome' : '--no-chrome']),
    // The other providers' skills, as project skills of an added folder (`<dir>/.claude/skills`); a tool-less run has none.
    ...(skillsDir ? ['--add-dir', skillsDir] : []),
    ...extraFolders.flatMap((f) => ['--add-dir', f]),
    // Orbit's session tools (start and list side sessions), beside the user's own MCP servers; a tool-less run has none.
    // Its `timeout` lets a call wait on a side session's turn (CALL_LIMIT_S).
    ...(tools ? ['--mcp-config', JSON.stringify({ mcpServers: { [SESSION_TOOLS_SERVER]: { type: 'stdio', ...tools, timeout: CALL_LIMIT_S.claude * 1000 } } })] : []),
    // A fork resumes the original into a new session under the id Orbit picked; once started, it resumes as itself.
    ...(opts.resume ? ['--resume', cfg.nativeRef] : fork ? ['--resume', cfg.forkFrom!, '--fork-session', '--session-id', cfg.nativeRef] : ['--session-id', cfg.nativeRef]),
  ]
}

/**
 * The only tools the child that ends a session's loops (Stop) has: the two that cancel them. Neither is deferred there
 * (verified live with haiku, 2026-12-03: system/init `tools` is exactly these two, no ToolSearch needed).
 */
export const STOP_LOOP_TOOLS = ['CronDelete', 'ScheduleWakeup'] as const

/**
 * The command line of the short-lived child Stop starts to end session `cfg.nativeRef`'s loops: it resumes the session
 * with only STOP_LOOP_TOOLS (`--tools`), no MCP server (`--strict-mcp-config` with none given), no user, project or
 * local settings file (`--setting-sources ""`, so no allow rule saved there applies; a session rule another process
 * was granted lived in that process only) and default permission mode, so each call asks Orbit (can_use_tool).
 * Throws on values buildClaudeArgs would refuse.
 */
export function buildStopLoopArgs(cfg: Pick<RunConfig, 'model'> & { nativeRef: string }): string[] {
  const refused = argsRefusal(cfg.nativeRef, { model: cfg.model, resume: true })
  if (refused) throw new Error(refused)
  return [
    ...baseArgs(cfg.model, 'default'),
    '--tools',
    STOP_LOOP_TOOLS.join(','),
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--resume',
    cfg.nativeRef,
  ]
}

/**
 * A kept child's launch as the adapter's RunConfig says it (the session id is the keeper config's sessionId, the folder
 * its cwd): typed fields a run keeper turns into the command line with buildClaudeArgs.
 */
export interface KeptClaudeChild {
  model: string
  effort?: string
  fast: boolean
  permissionProfile: PermissionProfile
  /** A new session forked from this one (buildClaudeArgs checks it). */
  forkFrom?: string
  tools?: 'none'
  /** The child gets Orbit's session tools (RunConfig.sessionTools), built for the keeper config's run. */
  sessionTools?: true
  /** The run's Chrome (RunConfig.chrome): --chrome when true, --no-chrome when false. */
  chrome?: boolean
  /** Resumes the session rather than starting it. */
  resume: boolean
  /** The run's skills folder (ClaudeLaunch), passed with --add-dir. */
  skillsDir?: string
  /** The run's extra folders (RunConfig.extraFolders), one --add-dir each; absent (a record from before them) or empty for none. */
  extraFolders?: string[]
}

/** How a claude child launches, beside its run's config: resumed or new, and with which skills folder. */
export interface ClaudeLaunch {
  resume: boolean
  /**
   * The run's injection folder (skills/inject.ts): the other providers' skills under `.claude/skills`, loaded with
   * --add-dir. Absent loads none, and a tool-less run never loads one.
   */
  skillsDir?: string
  /** The interactive TUI in Orbit's terminal (a resume) rather than a headless child. */
  interactive?: boolean
}

/** What a run keeper starts for `cfg`. */
export function keptChildOf(cfg: RunConfig, launch: ClaudeLaunch): KeptClaudeChild {
  return {
    model: cfg.model,
    ...(cfg.effort ? { effort: cfg.effort } : {}),
    fast: cfg.fast === true,
    permissionProfile: cfg.permissionProfile,
    ...(cfg.forkFrom !== undefined ? { forkFrom: cfg.forkFrom } : {}),
    ...(cfg.tools ? { tools: cfg.tools } : {}),
    ...(cfg.sessionTools ? { sessionTools: true as const } : {}),
    ...(cfg.chrome !== undefined ? { chrome: cfg.chrome } : {}),
    resume: launch.resume,
    ...(launch.skillsDir !== undefined ? { skillsDir: launch.skillsDir } : {}),
    extraFolders: [...(cfg.extraFolders ?? [])],
  }
}

/** A session id: letters, digits and dashes (SESSION_ID_RE, what Claude Code's history takes), not starting with a dash. */
const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID_RE.test(v) && !v.startsWith('-')

/** Characters a permission rule's path reads as a pattern (gitignore syntax), which would widen or break the skills folder's deny rule. */
const PATTERN_CHARS = /[*?[\]{}!\\]/

/** A skills folder its deny rule can name as written: absolute, normalized, one argument, no pattern character. */
const isSkillsFolder = (v: unknown): boolean =>
  isArgument(v) && isAbsolute(v) && normalize(v) === v && !v.endsWith('/') && !PATTERN_CHARS.test(v)

/**
 * A model id or an effort: any non-empty text that is one argument (no NUL, which an argv cannot hold, and no line
 * break). It is its own argv element after its flag, and no shell reads it, so no other character matters.
 */
const isArgument = (v: unknown): v is string => typeof v === 'string' && /^[^\0\r\n]+$/.test(v)

/**
 * Why a claude child of session `sessionId` may not start with these values, or null. One rule for every claude Orbit
 * starts, plain or kept (buildClaudeArgs, keptChildRefusal): each value is an argv element after its flag, so none may
 * start with '-', where the CLI could read it as a flag of its own; the session and a fork's source are session ids,
 * the source another session than the new one; model and effort one argument each; the skills folder an absolute path
 * of one argument, normalized (no `.`, `..`, doubled or trailing `/`) and with no pattern character, since its deny rule
 * names it as written.
 */
function argsRefusal(sessionId: unknown, v: { model: unknown; effort?: unknown; forkFrom?: unknown; skillsDir?: unknown; extraFolders?: unknown; resume: boolean }): string | null {
  if (!isSessionId(sessionId)) return `Claude session id ${JSON.stringify(sessionId)} is not a session id (letters, digits and dashes, not starting with one)`
  for (const [what, value] of [['model', v.model], ['effort', v.effort]] as const) {
    if (what === 'effort' && value === undefined) continue
    if (!isArgument(value)) return `Claude ${what} ${JSON.stringify(value)} is not one argument`
    if (value.startsWith('-')) return `Claude ${what} ${JSON.stringify(value)} starts with "-", which the CLI could read as a flag`
  }
  if (!v.resume && v.forkFrom !== undefined && (!isSessionId(v.forkFrom) || v.forkFrom === sessionId)) {
    return `Cannot fork Claude session ${JSON.stringify(v.forkFrom)} into ${String(sessionId)}`
  }
  if (v.skillsDir !== undefined && !isSkillsFolder(v.skillsDir)) {
    return `Claude skills folder ${JSON.stringify(v.skillsDir)} is not a normalized absolute path of one argument without pattern characters`
  }
  if (v.extraFolders !== undefined) {
    if (!Array.isArray(v.extraFolders)) return 'Claude extra folders are a list of paths'
    for (const f of v.extraFolders as unknown[]) {
      if (!isArgument(f) || !isAbsolute(f)) return `Claude extra folder ${JSON.stringify(f)} is not an absolute path of one argument`
      if (f.startsWith('-')) return `Claude extra folder ${JSON.stringify(f)} starts with "-", which the CLI could read as a flag`
    }
  }
  return null
}

const KEPT_CHILD_FIELDS = new Set(['model', 'effort', 'fast', 'permissionProfile', 'forkFrom', 'tools', 'sessionTools', 'chrome', 'skillsDir', 'extraFolders', 'resume'])

/** Why `v` is not a KeptClaudeChild (every field it has, of its type, and nothing else), or null when it is one. */
function keptChildShapeRefusal(v: unknown): string | null {
  if (!isRecord(v)) return 'a kept Claude child is an object of its typed fields'
  const extra = Object.keys(v).find((k) => !KEPT_CHILD_FIELDS.has(k))
  if (extra !== undefined) return `a kept Claude child has no field ${JSON.stringify(extra)}`
  if (v['forkFrom'] !== undefined && typeof v['forkFrom'] !== 'string') return `Cannot fork Claude session ${JSON.stringify(v['forkFrom'])}: not a session id`
  if (v['skillsDir'] !== undefined && typeof v['skillsDir'] !== 'string') return 'a kept Claude child\'s skillsDir is a path'
  // Absent in a child record an Orbit from before extra folders wrote: it reads as none.
  if (v['extraFolders'] !== undefined && !isStrings(v['extraFolders'])) return 'a kept Claude child\'s extraFolders is a list of paths'
  if (v['sessionTools'] !== undefined && v['sessionTools'] !== true) return 'a kept Claude child\'s sessionTools is true or absent'
  if (v['chrome'] !== undefined && typeof v['chrome'] !== 'boolean') return 'a kept Claude child\'s chrome is a boolean or absent'
  const typed =
    typeof v['fast'] === 'boolean' && isPermissionProfile(v['permissionProfile']) && (v['tools'] === undefined || v['tools'] === 'none') && typeof v['resume'] === 'boolean'
  return typed ? null : 'a kept Claude child needs fast, a permission profile, resume and at most tools "none"'
}

/** Every field a KeptClaudeChild has, of its type, and nothing else. */
export const isKeptClaudeChild = (v: unknown): v is KeptClaudeChild => keptChildShapeRefusal(v) === null

/**
 * Why a kept child of session `sessionId` may not start as `child`, or null. Applied by spawnKept before it starts a
 * keeper (so a bad run fails in Orbit with this reason) and by the keeper to the config it is given: the child a
 * KeptClaudeChild, its values by buildClaudeArgs's own rule (argsRefusal).
 */
export function keptChildRefusal(sessionId: unknown, child: unknown): string | null {
  return keptChildShapeRefusal(child) ?? argsRefusal(sessionId, child as KeptClaudeChild)
}
