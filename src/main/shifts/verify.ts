/**
 * Orbit's own check of a shift worker's result: the confirmed check command, run by Orbit (never the worker) on the
 * exact content the worker left, inside the worker's fence, with the result bound to that content's git tree.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { errorMessage } from '../../shared/errors'
import type { ShiftCheckResult } from '../../shared/shifts'
import type { SpawnAppServer } from '../providers/codex/appServer'
import { type ContainedResult, type Fence, runContained } from '../providers/codex/contained'
import { changedPinned, commitSnapshot, commitTree, filledSubmodules, headCommit, headSubmodules, nestedRepositories, resultTree } from './workspace'

/** The most output kept of each stream (stdout, stderr) of one check run; the rest is cut by Codex. */
const CHECK_OUTPUT_BYTES = 256 * 1024

export interface CheckRun {
  /** The Codex binary. */
  bin: string
  /** Where the check runs: the worker's folder in its workspace (pinned paths are read relative to it). */
  folder: string
  fence: Fence
  /** One shell command line. */
  command: string
  /** Stops the check: its process is terminated and its server stopped; runCheck then rejects with the reason. */
  signal: AbortSignal
  spawn?: SpawnAppServer
}

/** Runs the check's command line with /bin/sh under the worker's own fence (runContained), its output bounded. */
export function runCheck(run: CheckRun): Promise<ContainedResult> {
  return runContained({ ...run, argv: ['/bin/sh', '-c', run.command], outputBytes: CHECK_OUTPUT_BYTES })
}

export interface VerifyInput extends Omit<CheckRun, 'command'> {
  /** The worktree's root (where the result tree is read and the snapshot committed). */
  root: string
  branch: string
  /** The commit the item started from: pinned paths and nested repositories are compared against it. */
  baseCommit: string
  /** The confirmed check; empty for none. */
  check: string
  pinned: readonly string[]
  /** Where the check's bounded output is kept. */
  logPath: string
  /** The snapshot commit's message. */
  message: string
}

export interface Verified {
  result: ShiftCheckResult
  exitCode: number | null
  /** The tree the check ran on; null when the result could not be read. */
  inputTree: string | null
  /** The commit made of that tree on the worker's branch once it passed (null when it passed with no change). */
  snapshotCommit: string | null
  logPath: string | null
  detail: string | null
}

/**
 * Verifies a worker's result, bound to its content: reads the result as one git tree, refuses a result whose files the
 * tree does not hold (a new or changed nested repository, files where it keeps a submodule) or that changes a pinned
 * path, runs the check, then reads the tree again. Only an unchanged tree, still holding every file, binds the check's
 * exit to that content; a passing check commits exactly that tree on the worker's local branch (never pushed). A stop
 * rejects.
 */
export async function verifyResult(input: VerifyInput): Promise<Verified> {
  const none = { exitCode: null, snapshotCommit: null, logPath: null }
  const [parent, submodules] = await Promise.all([headCommit(input.root), headSubmodules(input.root)])
  const [tree, filled] = await Promise.all([resultTree(input.root, submodules), filledSubmodules(input.root, submodules)])
  const [nested, pinned] = await Promise.all([
    nestedRepositories(input.root, input.baseCommit, tree),
    changedPinned(input.root, input.folder, input.baseCommit, tree, input.pinned),
  ])
  // A nested repository's files can change under the check without changing the tree, and a pass would commit a gitlink
  // to a commit this repository does not have: nothing is bound, nothing committed.
  if (nested.length > 0) {
    const at = nested.length === 1 ? `a nested repository at ${nested[0]}` : `nested repositories at ${nested.join(', ')}`
    return { ...none, result: 'unavailable', inputTree: tree, detail: `The result holds ${at}, whose files Orbit cannot check` }
  }
  // The tree keeps a submodule as a commit id, never its files: whatever is in its folder is outside the tree.
  if (filled.length > 0) {
    return { ...none, result: 'unavailable', inputTree: tree, detail: `The result has files where it keeps a submodule (${filled.join(', ')}), which Orbit cannot check` }
  }
  if (pinned.length > 0) return { ...none, result: 'pinned_changed', inputTree: tree, detail: `Changed pinned paths: ${pinned.join(', ')}` }
  if (!input.check.trim()) return { ...none, result: 'unavailable', inputTree: tree, detail: 'No check was confirmed' }

  let ran: ContainedResult
  try {
    ran = await runCheck({ ...input, command: input.check })
  } catch (err) {
    if (input.signal.aborted) throw err
    return { ...none, result: 'unavailable', inputTree: tree, detail: `The check could not run: ${errorMessage(err)}` }
  }
  await mkdir(dirname(input.logPath), { recursive: true })
  await writeFile(input.logPath, `$ ${input.check}\n${ran.stdout}${ran.stderr}\n[exit ${ran.exitCode}]\n`, { mode: 0o600 })
  const ranOn = { exitCode: ran.exitCode, inputTree: tree, logPath: input.logPath }

  // Hashed in full again, through a fresh index: the binding never trusts a stat cache the worker's files could sway.
  const [after, filledAfter] = await Promise.all([resultTree(input.root, submodules), filledSubmodules(input.root, submodules)])
  if (after !== tree || filledAfter.length > 0) {
    return { ...ranOn, result: 'modified', snapshotCommit: null, detail: 'The files changed while the check ran, so its result is bound to nothing' }
  }
  if (ran.exitCode !== 0) return { ...ranOn, result: 'failed', snapshotCommit: null, detail: null }
  if (tree === (await commitTree(input.root, parent))) {
    // HEAD past the base is Orbit's own snapshot of this very tree, from a check cut off before its result was recorded
    // (a quit, a second check of the same turn): this pass is of that snapshot.
    if (parent !== input.baseCommit) return { ...ranOn, result: 'passed', snapshotCommit: parent, detail: null }
    return { ...ranOn, result: 'passed', snapshotCommit: null, detail: 'The result changes nothing' }
  }
  const snapshotCommit = await commitSnapshot(input.root, input.branch, tree, parent, input.message)
  return { ...ranOn, result: 'passed', snapshotCommit, detail: null }
}
