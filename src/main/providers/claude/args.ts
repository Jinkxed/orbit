/**
 * The command line of a `claude` child Orbit starts: the adapter's for a plain child, a run keeper's for a kept one
 * (keeper.ts builds it itself from its config's typed fields, never taking args from the config), and those typed fields
 * (KeptClaudeChild), which the adapter writes and the keeper and Orbit read back alike. Electron-free.
 */
import { isRecord } from '../../../shared/guards'
import { isPermissionProfile, type PermissionProfile } from '../../../shared/types'
import type { RunConfig } from '../types'
import { SESSION_ID_RE } from './history'

/**
 * The command line of a claude child of session `cfg.nativeRef`. Throws when its values break the one rule for them
 * (argsRefusal), which a run keeper applies to its config too.
 */
export function buildClaudeArgs(
  cfg: RunConfig,
  opts: { resume: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!cfg.nativeRef) throw new Error('buildClaudeArgs needs a session id in cfg.nativeRef')
  const refused = argsRefusal(cfg.nativeRef, { ...cfg, resume: opts.resume })
  if (refused) throw new Error(refused)
  const fork = !opts.resume && cfg.forkFrom !== undefined
  const toolless = cfg.tools === 'none'
  const mode = toolless
    ? 'manual'
    : env['ORBIT_FORCE_PROMPTS'] === '1'
      ? 'default'
      : cfg.permissionProfile === 'full'
        ? 'bypassPermissions'
        : 'auto'
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    cfg.model,
    '--permission-prompts',
    'host',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    mode,
    ...(cfg.effort ? ['--effort', cfg.effort] : []),
    // Always explicit, so a fastMode saved by /fast in a terminal session never makes an Orbit run fast (and costly).
    // Per launch: --settings fast mode applies to this session only and is not saved (code.claude.com/docs/en/fast-mode).
    '--settings',
    JSON.stringify({ fastMode: cfg.fast === true }),
    // No tools: an empty string disables the built-ins (`claude --help`: --tools ""); safe mode drops hooks, MCP
    // servers, plugins and CLAUDE.md (not --bare, which drops OAuth); strict config loads no MCP server file.
    ...(toolless ? ['--tools', '', '--safe-mode', '--strict-mcp-config'] : []),
    // A fork resumes the original into a new session under the id Orbit picked; once started, it resumes as itself.
    ...(opts.resume ? ['--resume', cfg.nativeRef] : fork ? ['--resume', cfg.forkFrom!, '--fork-session', '--session-id', cfg.nativeRef] : ['--session-id', cfg.nativeRef]),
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
  /** Resumes the session rather than starting it. */
  resume: boolean
}

/** What a run keeper starts for `cfg`. */
export function keptChildOf(cfg: RunConfig, resume: boolean): KeptClaudeChild {
  return {
    model: cfg.model,
    ...(cfg.effort ? { effort: cfg.effort } : {}),
    fast: cfg.fast === true,
    permissionProfile: cfg.permissionProfile,
    ...(cfg.forkFrom !== undefined ? { forkFrom: cfg.forkFrom } : {}),
    ...(cfg.tools ? { tools: cfg.tools } : {}),
    resume,
  }
}

/** A session id: letters, digits and dashes (SESSION_ID_RE, what Claude Code's history takes), not starting with a dash. */
const isSessionId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID_RE.test(v) && !v.startsWith('-')

/**
 * A model id or an effort: any non-empty text that is one argument (no NUL, which an argv cannot hold, and no line
 * break). It is its own argv element after its flag, and no shell reads it, so no other character matters.
 */
const isArgument = (v: unknown): v is string => typeof v === 'string' && /^[^\0\r\n]+$/.test(v)

/**
 * Why a claude child of session `sessionId` may not start with these values, or null. One rule for every claude Orbit
 * starts, plain or kept (buildClaudeArgs, keptChildRefusal): each value is an argv element after its flag, so none may
 * start with '-', where the CLI could read it as a flag of its own; the session and a fork's source are session ids,
 * the source another session than the new one; model and effort one argument each.
 */
function argsRefusal(sessionId: unknown, v: { model: unknown; effort?: unknown; forkFrom?: unknown; resume: boolean }): string | null {
  if (!isSessionId(sessionId)) return `Claude session id ${JSON.stringify(sessionId)} is not a session id (letters, digits and dashes, not starting with one)`
  for (const [what, value] of [['model', v.model], ['effort', v.effort]] as const) {
    if (what === 'effort' && value === undefined) continue
    if (!isArgument(value)) return `Claude ${what} ${JSON.stringify(value)} is not one argument`
    if (value.startsWith('-')) return `Claude ${what} ${JSON.stringify(value)} starts with "-", which the CLI could read as a flag`
  }
  if (!v.resume && v.forkFrom !== undefined && (!isSessionId(v.forkFrom) || v.forkFrom === sessionId)) {
    return `Cannot fork Claude session ${JSON.stringify(v.forkFrom)} into ${String(sessionId)}`
  }
  return null
}

const KEPT_CHILD_FIELDS = new Set(['model', 'effort', 'fast', 'permissionProfile', 'forkFrom', 'tools', 'resume'])

/** Why `v` is not a KeptClaudeChild (every field it has, of its type, and nothing else), or null when it is one. */
function keptChildShapeRefusal(v: unknown): string | null {
  if (!isRecord(v)) return 'a kept Claude child is an object of its typed fields'
  const extra = Object.keys(v).find((k) => !KEPT_CHILD_FIELDS.has(k))
  if (extra !== undefined) return `a kept Claude child has no field ${JSON.stringify(extra)}`
  if (v['forkFrom'] !== undefined && typeof v['forkFrom'] !== 'string') return `Cannot fork Claude session ${JSON.stringify(v['forkFrom'])}: not a session id`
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
