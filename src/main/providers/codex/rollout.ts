import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isPlainRef } from '../../../shared/runs'
import { sessionStep } from '../../../shared/thread'
import type { SessionStep } from '../../../shared/types'
import { isMissing } from '../../fsErrors'
import { parseCodexThread } from '../../outside/thread/codex'
import { COMPRESSED_SUFFIX, isCompressedRecord, readTailLines, type RecordLine } from '../../outside/thread/tail'
import { codexHome } from './lockdown'

/** How much of a rollout's end is read: a turn's end event is among its last lines, so this always holds it. */
export const ROLLOUT_TAIL_BYTES = 1024 * 1024
/**
 * How far back a rollout is read, once, when its ROLLOUT_TAIL_BYTES tail holds neither its open turn's start nor a
 * step (a tool output larger than the tail): far enough for the call before any output a turn plausibly writes.
 */
const ROLLOUT_WIDE_BYTES = 8 * 1024 * 1024

/** Codex's turn lifecycle events: a turn starts with one, and ends with one of the others. */
const LIFECYCLE: Record<string, 'start' | 'end'> = { task_started: 'start', task_complete: 'end', turn_aborted: 'end' }

/**
 * A Codex rollout's last turn while it is still open, with its latest step; null once it ended, or when the file is
 * gone. A turn is open when it started (`task_started`) and has no end since (`task_complete`, or `turn_aborted` when
 * stopped or interrupted). Codex writes one or the other for every turn that ends, so an open turn is one another
 * process (the Codex app, a terminal) is running. Its step is what the thread view (parseCodexThread) shows last for
 * it: its newest tool call, else its newest assistant text on one line; null when its newest item is a message of
 * Chad's, or it has none yet. Reads the file's last ROLLOUT_TAIL_BYTES back from the end, and once more its last
 * ROLLOUT_WIDE_BYTES when that tail holds neither a lifecycle event nor a step; a tail with no lifecycle event at all
 * is a turn still writing its output, so open. Read only.
 */
export async function rolloutOpenTurn(path: string): Promise<{ step: SessionStep | null } | null> {
  const tail = await readTailLines(path, ROLLOUT_TAIL_BYTES)
  if (!tail) return null
  let turn = lastTurn(tail.lines)
  if (tail.truncated && !turn.lifecycle && turn.step === undefined) {
    const wide = await readTailLines(path, ROLLOUT_WIDE_BYTES)
    if (!wide) return null
    turn = lastTurn(wide.lines)
  }
  // With no lifecycle event, open or not is the first tail's to say: a wider read only looks further back for a step.
  const open = turn.lifecycle ? turn.lifecycle === 'start' : tail.truncated
  return open ? { step: turn.step ?? null } : null
}

/**
 * The newest lifecycle event among a rollout's `lines` (null when none) and the step after it: undefined when no line
 * after it yields a thread item.
 */
function lastTurn(lines: readonly RecordLine[]): { lifecycle: 'start' | 'end' | null; step: SessionStep | null | undefined } {
  let step: SessionStep | null | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const kind = lifecycle(line.text)
    if (kind) return { lifecycle: kind, step }
    if (step !== undefined) continue
    const item = parseCodexThread([line]).items[0]
    if (item) step = item.kind === 'tools' ? sessionStep(item.calls.at(-1), null) : item.kind === 'assistant' ? sessionStep(null, item.text) : null
  }
  return { lifecycle: null, step }
}

function lifecycle(line: string): 'start' | 'end' | null {
  if (!line.includes('task_') && !line.includes('turn_aborted')) return null
  try {
    const o = JSON.parse(line) as { type?: unknown; payload?: { type?: unknown } }
    const kind = o.type === 'event_msg' ? o.payload?.type : undefined
    return typeof kind === 'string' ? (LIFECYCLE[kind] ?? null) : null
  } catch {
    return null
  }
}

/** Plain rollouts already found, by Codex home and thread id; a remembered path is checked before it is used again. */
const found = new Map<string, { path: string }>()
/** When a search found no rollout, by the same key: one is not searched for again within MISS_TTL_MS. */
const missed = new Map<string, number>()
/** How long a search that found nothing is remembered: a thread view re-reading on every change walks the folders at most this often. */
const MISS_TTL_MS = 2_000
/**
 * Read only: the rollout Codex writes a thread to, `rollout-<time>-<thread id>.jsonl`, under $CODEX_HOME's dated
 * `sessions` folders or `archived_sessions`, or, once Codex compressed it after the thread finished, the same name with
 * `.zst` (isCompressedRecord: read whole). Several files for one id: the newest written, plain or compressed alike, so a
 * stale plain copy never stands in for a newer compressed one. Null when there is none, or for an id that is not a plain
 * token (it could never name a rollout).
 */
export async function findRollout(threadId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!isPlainRef(threadId)) return null
  const home = codexHome(env)
  const key = `${home}\0${threadId}`
  // Only a plain rollout is remembered, used until it is gone (compressed, or moved by archiving). A compressed one stays
  // where it is when its thread is taken up again and Codex writes a plain rollout elsewhere, so it is searched for every
  // time: a scan of a session that moved must never read the old archive in its place.
  const known = found.get(key)
  if (known && (await modified(known.path)) !== null) return known.path
  found.delete(key)
  const missedAt = missed.get(key)
  if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return null
  missed.delete(key)
  const suffix = `-${threadId}.jsonl`
  let best: { path: string; mtimeMs: number } | null = null
  for (const dir of [join(home, 'sessions'), join(home, 'archived_sessions')]) {
    for (const name of await listRecursive(dir)) {
      const file = basename(name)
      if (!file.startsWith('rollout-') || !(file.endsWith(suffix) || file.endsWith(suffix + COMPRESSED_SUFFIX))) continue
      const path = join(dir, name)
      const mtimeMs = await modified(path)
      if (mtimeMs !== null && (!best || mtimeMs > best.mtimeMs)) best = { path, mtimeMs }
    }
  }
  if (!best) missed.set(key, Date.now())
  else if (!isCompressedRecord(best.path)) found.set(key, { path: best.path })
  return best?.path ?? null
}

/** Every entry under `dir`, relative to it; none when it does not exist. */
async function listRecursive(dir: string): Promise<string[]> {
  try {
    return await readdir(dir, { recursive: true })
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}

/** A file's mtime, or null when it is gone. */
async function modified(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}
