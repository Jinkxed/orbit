import { open, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isPlainRef } from '../../../shared/runs'
import { isMissing } from '../../fsErrors'
import { codexHome } from './lockdown'

/** How much of a rollout's end is read: a turn's end event is among its last lines, so this always holds it. */
export const ROLLOUT_TAIL_BYTES = 1024 * 1024

/** Codex's turn lifecycle events: a turn starts with one, and ends with one of the others. */
const LIFECYCLE: Record<string, 'start' | 'end'> = { task_started: 'start', task_complete: 'end', turn_aborted: 'end' }

/**
 * Whether a Codex rollout's last turn is still open: it started (`task_started`) and has no end since
 * (`task_complete`, or `turn_aborted` when stopped or interrupted). Codex writes one or the other for every turn that
 * ends, so an open turn is one another process (the Codex app, a terminal) is running. Reads only the file's last
 * ROLLOUT_TAIL_BYTES; a tail with no lifecycle event at all is a turn still writing its output, so open. False when the
 * file is gone. Read only.
 */
export async function rolloutTurnOpen(path: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, 'r')
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, ROLLOUT_TAIL_BYTES)
    const buf = Buffer.allocUnsafe(length)
    await handle.read(buf, 0, length, size - length)
    // A cut tail's first line is partial; it fails to parse and is skipped.
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const kind = lifecycle(lines[i]!)
      if (kind) return kind === 'start'
    }
    return size > length
  } finally {
    await handle.close()
  }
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

/** Rollouts already found, by Codex home and thread id; a remembered path is checked before it is used again. */
const found = new Map<string, string>()
/** When a search found no rollout, by the same key: one is not searched for again within MISS_TTL_MS. */
const missed = new Map<string, number>()
/** How long a search that found nothing is remembered: a thread view re-reading on every change walks the folders at most this often. */
const MISS_TTL_MS = 2_000

/**
 * Read only: the rollout Codex writes a thread to, `rollout-<time>-<thread id>.jsonl`, under $CODEX_HOME's dated
 * `sessions` folders or `archived_sessions`. Several files for one id: the newest. Null when there is none, or for an id
 * that is not a plain token (it could never name a rollout).
 */
export async function findRollout(threadId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!isPlainRef(threadId)) return null
  const home = codexHome(env)
  const key = `${home}\0${threadId}`
  const known = found.get(key)
  if (known && (await modified(known)) !== null) return known
  found.delete(key)
  const missedAt = missed.get(key)
  if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return null
  missed.delete(key)
  const suffix = `-${threadId}.jsonl`
  let best: { path: string; mtimeMs: number } | null = null
  for (const dir of [join(home, 'sessions'), join(home, 'archived_sessions')]) {
    for (const name of await listRecursive(dir)) {
      const file = basename(name)
      if (!file.startsWith('rollout-') || !file.endsWith(suffix)) continue
      const path = join(dir, name)
      const mtimeMs = await modified(path)
      if (mtimeMs !== null && (!best || mtimeMs > best.mtimeMs)) best = { path, mtimeMs }
    }
  }
  if (best) found.set(key, best.path)
  else missed.set(key, Date.now())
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
