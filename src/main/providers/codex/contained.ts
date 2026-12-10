import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname } from 'node:path'
import { readGitPointer } from '../../git/pointer'
import { isInside, realOrSelf } from '../../paths'
import type { ContainedExecution } from '../types'
import { openAppServer, type SpawnAppServer } from './appServer'
import { DISABLED_FEATURES, threadConfig } from './lockdown'
import type { JsonValue } from './protocol/serde_json/JsonValue'
import type { CommandExecResponse } from './protocol/v2/CommandExecResponse'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'

/** The named Codex permission profile a shift worker runs under; defined in the thread's own config, never the user's. */
export const SHIFT_PROFILE = 'orbit-shift'

/** The MCP server name of a shift worker's reporting tools (shifts/tools.ts). */
export const SHIFT_TOOLS_SERVER = 'orbit_shift'

/** The lockdown's features a shift worker keeps: it edits and tests inside its fence (apply_patch has no flag). */
const WORKER_KEEPS: readonly (typeof DISABLED_FEATURES)[number][] = ['shell_tool', 'unified_exec', 'view_image', 'sleep_tool']

/**
 * Feature flags off on a shift worker: every one the housekeeping lockdown turns off (DISABLED_FEATURES) but
 * WORKER_KEEPS, so a feature the lockdown turns off later is off here too. That is anything that reaches past its
 * workspace (connectors, plugins, browsers, computer use, image generation), starts other agents (subagents), writes
 * outside it (memories), runs the user's own programs outside the sandbox (lifecycle hooks), or continues on its own
 * past a stop (goals).
 */
const CONTAINED_FEATURES_OFF = DISABLED_FEATURES.filter((f) => !WORKER_KEEPS.includes(f))

/** How long one reporting call may take: each records a row and answers at once. */
const REPORT_TIMEOUT_S = 30

/** What a fence is beside its folder: the reporting server is a thread's alone. */
export type Fence = Pick<ContainedExecution, 'scratch' | 'denied'>

/** The paths a worker writes besides its folder and scratch folder (`:slash_tmp` below), as written and as macOS resolves them. */
export const WORKER_WRITES: readonly string[] = ['/tmp', '/private/tmp']

/** Whether a real path is in WORKER_WRITES. */
export const workerWrites = (real: string): boolean => WORKER_WRITES.some((root) => isInside(root, real))

/**
 * Where every scratch folder is made: the user temp folder, a real path (Codex refuses a writable root with a link in
 * it), which shiftProfile keeps read-only (`:tmpdir`), so nothing a worker runs can put a link or a folder of its own
 * where write is granted next (feasibility.md, "The scratch folder stays Orbit's"). Null when it is missing, or in
 * WORKER_WRITES.
 */
export function scratchParent(): string | null {
  let real: string
  try {
    real = realpathSync.native(tmpdir())
  } catch {
    return null
  }
  return workerWrites(real) ? null : real
}

/**
 * The `orbit-shift` profile: Codex's `:workspace` (its `.git` and `.codex` stay read-only) writing `folder` and the
 * scratch folder, reading the user temp folder without writing it (a project kept there stays fenced), writing /tmp
 * (Apple's git shim caches there), denying `denied` outright, with the network off, which also refuses Unix socket
 * connections (Docker's, the SSH agent's, Orbit's own). The workspace and scratch come after the denials: a workspace
 * inside Orbit's data root is writable, the more specific path winning over the root's deny (probed). The scratch
 * folder's parent (scratchParent) is named read-only here too, not only through `:tmpdir`: Codex reads that from its
 * app-server's TMPDIR, and a worker's server started before Orbit relaunched may have another.
 */
export function shiftProfile(folder: string, fence: Fence): { [key: string]: JsonValue } {
  const filesystem: Record<string, string> = Object.fromEntries(fence.denied.map((path) => [path, 'deny']))
  filesystem[folder] = 'write'
  filesystem[dirname(fence.scratch)] = 'read'
  filesystem[fence.scratch] = 'write'
  filesystem[':tmpdir'] = 'read'
  filesystem[':slash_tmp'] = 'write'
  return { extends: ':workspace', filesystem, network: { enabled: false } }
}

/**
 * The paths Codex may take a fenced folder's project to be when it reads the project's trust: the folder, the root of
 * its worktree and, for a linked worktree, the main repository's (where Codex keeps a worktree's trust). Read from the
 * nearest `.git` (git/pointer.ts), which the fence keeps read-only (live-probed); no git runs. A `.git` that cannot be
 * read throws: a parent's project would not be this one, and a root left out could be trusted.
 */
export function projectRoots(folder: string): string[] {
  // A folder that is gone (a workspace removed after its review) has no project to trust; Codex refuses to start there.
  const real = realOrSelf(folder)
  const read = readGitPointer(real)
  if (read.refused) throw new Error(`Could not read the Git repository of ${real}, so Codex could trust it`)
  const p = read.pointer
  if (!p) return [real]
  return [...new Set([real, p.root, ...(p.linked && basename(p.commonDir) === '.git' ? [dirname(p.commonDir)] : [])])]
}

/**
 * The fence as Codex config, one object for a worker's thread (codexContained) and the check runner's server
 * (shiftProfileFlags) alike, so no setting is in one and not the other:
 * - Every path the project could be read as is explicitly untrusted. Codex trusts a project on its own when a thread may
 *   write it, keeps that trust in the user's config.toml, and then loads the project's `.codex/config.toml`, whose
 *   `sandbox_mode` replaces a permissions profile and deny list and whose MCP servers start as the user (openai/codex
 *   #64487). An explicit untrusted is never overridden or written over (openai/codex#18626), so a repository's own Codex
 *   config never reaches a worker or its check, and a shift leaves the engineer's trust list as it was.
 * - `default_permissions` names the profile: Codex refuses a config with profiles and no default (probed: "failed to
 *   load workspace requirements" on the turn; the check runner's server exits at once).
 * - Commands get core environment variables only (no tokens), with TMPDIR at the scratch folder.
 * - Every CONTAINED_FEATURES_OFF flag is off, and so is config.toml's after-turn `notify` program.
 */
export function fenceConfig(folder: string, fence: Fence) {
  return {
    default_permissions: SHIFT_PROFILE,
    permissions: { [SHIFT_PROFILE]: shiftProfile(folder, fence) },
    shell_environment_policy: { inherit: 'core', set: { TMPDIR: fence.scratch } },
    features: Object.fromEntries(CONTAINED_FEATURES_OFF.map((f) => [f, false])),
    notify: [],
    projects: Object.fromEntries(projectRoots(folder).map((root) => [root, { trust_level: 'untrusted' }])),
  } satisfies { [key: string]: JsonValue }
}

/**
 * A shift worker's thread settings (RunConfig.contained), for its start and every resume alike: Codex refuses to resume
 * a thread saved under a profile its resume does not define (probed), so a resume can never widen it. The fence
 * (fenceConfig) over the housekeeping lockdown's thread config (web search off, every user MCP server off by name), with
 * the reporting server the only MCP server; approvals are never asked, so a refused command fails rather than
 * escalating.
 */
export function codexContained(
  folder: string,
  contained: ContainedExecution,
  userServers: readonly string[],
): Pick<ThreadStartParams, 'approvalPolicy' | 'permissions' | 'config'> {
  const locked = threadConfig(userServers)
  const { command, args, env } = contained.report
  return {
    approvalPolicy: 'never',
    permissions: SHIFT_PROFILE,
    config: {
      ...locked,
      // The fence's features replace the lockdown's: the worker keeps its shell.
      ...fenceConfig(folder, contained),
      // A user server of the same name is replaced, never kept or merely disabled.
      mcp_servers: { ...locked.mcp_servers, [SHIFT_TOOLS_SERVER]: { command, args, env, tool_timeout_sec: REPORT_TIMEOUT_S } },
    },
  }
}

/** A TOML value for a `-c key=value` flag: JSON strings, numbers, booleans and arrays read the same in TOML. */
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`).join(',')}}`
  return JSON.stringify(value)
}

/**
 * The app-server flags that define the fence (fenceConfig) with `orbit-shift` as the default profile, for the check
 * runner's own server (runContained): its command/exec runs under the same fence as the worker's commands. The profile
 * goes in under its own key (`permissions.orbit-shift`), the form the route was proven with.
 */
export function shiftProfileFlags(folder: string, fence: Fence): string[] {
  return Object.entries(fenceConfig(folder, fence)).flatMap(([key, value]) =>
    key === 'permissions'
      ? Object.entries(value).flatMap(([name, profile]) => ['-c', `permissions.${name}=${toml(profile)}`])
      : ['-c', `${key}=${toml(value)}`],
  )
}

/** One command run under a fence on a server of its own, outside any thread (runContained). */
export interface ContainedCommand {
  /** The Codex binary. */
  bin: string
  /** Where it runs: the fenced folder. */
  folder: string
  fence: Fence
  argv: string[]
  /** The most output kept of each stream (stdout, stderr); the rest is cut by Codex. */
  outputBytes: number
  /** Stops it: its process is terminated and its server stopped; runContained then rejects with the reason. */
  signal: AbortSignal
  spawn?: SpawnAppServer
}

/** How a contained command ended: its exit code and its output, each stream cut at ContainedCommand.outputBytes. */
export interface ContainedResult {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Runs one command under the fence, on an app-server of its own whose default profile is `orbit-shift`: it writes only
 * the folder, its scratch folder and /tmp, has no network, reads no credentials and gets core environment variables
 * only, so a command the worker could have edited reaches nothing the worker could not. No time limit (process starts
 * wait on the process, not a clock); `signal` ends it.
 */
export async function runContained(run: ContainedCommand): Promise<ContainedResult> {
  if (run.signal.aborted) throw run.signal.reason
  // The server's lifetime is this call's: close() ends it. A Stop while it starts ends it there (openAppServer closes a
  // server stopped before it answers); once it answers, Stop terminates the command first, so nothing outlives it.
  const starting = new AbortController()
  const stopStart = () => starting.abort(run.signal.reason)
  run.signal.addEventListener('abort', stopStart, { once: true })
  const server = await openAppServer(run.bin, starting.signal, 'Orbit only runs the check', run.spawn, {
    args: shiftProfileFlags(run.folder, run.fence),
    cwd: run.folder,
  })
    .catch((err: unknown) => {
      throw run.signal.aborted ? run.signal.reason : err
    })
    .finally(() => run.signal.removeEventListener('abort', stopStart))
  const processId = `orbit-check-${randomUUID()}`
  const terminate = () => void server.rpc('command/exec/terminate', { processId }).catch(() => {})
  try {
    if (run.signal.aborted) throw run.signal.reason
    run.signal.addEventListener('abort', terminate, { once: true })
    const done = (await server.rpc('command/exec', {
      command: run.argv,
      cwd: run.folder,
      processId,
      env: { TMPDIR: run.fence.scratch },
      outputBytesCap: run.outputBytes,
      disableTimeout: true,
      permissionProfile: SHIFT_PROFILE,
    })) as CommandExecResponse
    if (run.signal.aborted) throw run.signal.reason
    return done
  } finally {
    run.signal.removeEventListener('abort', terminate)
    await server.close()
  }
}
