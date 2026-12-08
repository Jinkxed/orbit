import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isPlainRef } from '../../../shared/runs'
import { sessionStep } from '../../../shared/thread'
import type { SessionStep } from '../../../shared/types'
import { isMissing } from '../../fsErrors'
import { parseCodexThread } from '../../outside/thread/codex'
import { COMPRESSED_SUFFIX, isCompressedRecord, readTailLines, type RecordLine } from '../../outside/thread/tail'
import { escapeRegExp } from '../../../shared/text'
import { NEWLINE } from '../claude/history'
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
  const best = await newest((await rolloutsById(home)).get(threadId) ?? [])
  if (!best) missed.set(key, Date.now())
  else if (!isCompressedRecord(best)) found.set(key, { path: best })
  return best
}

/**
 * Read only: findRollout for the many threads of one listing, walking the folders at most once, the first time a
 * thread is looked up; every later lookup reads that walk. It remembers nothing past itself (findRollout's memory is
 * its own), so a listing that looks nothing up walks nothing.
 */
export function rolloutFinder(env: NodeJS.ProcessEnv = process.env): (threadId: string) => Promise<string | null> {
  let walk: Promise<Map<string, string[]>> | null = null
  return async (threadId) => {
    if (!isPlainRef(threadId)) return null
    walk ??= rolloutsById(codexHome(env))
    return newest((await walk).get(threadId) ?? [])
  }
}

/** A rollout's file name, plain or compressed; its group is the thread id. */
const ROLLOUT_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(.+)\\.jsonl(?:${escapeRegExp(COMPRESSED_SUFFIX)})?$`)

/** Every rollout under $CODEX_HOME's `sessions` and `archived_sessions` folders, by thread id: one walk of each. */
async function rolloutsById(home: string): Promise<Map<string, string[]>> {
  const byId = new Map<string, string[]>()
  for (const dir of [join(home, 'sessions'), join(home, 'archived_sessions')]) {
    for (const name of await listRecursive(dir)) {
      const id = ROLLOUT_NAME.exec(basename(name))?.[1]
      if (!id) continue
      const paths = byId.get(id)
      if (paths) paths.push(join(dir, name))
      else byId.set(id, [join(dir, name)])
    }
  }
  return byId
}

/** The newest written of these rollouts, plain or compressed alike; null when none of them is left. */
async function newest(paths: readonly string[]): Promise<string | null> {
  let best: { path: string; mtimeMs: number } | null = null
  for (const path of paths) {
    const mtimeMs = await modified(path)
    if (mtimeMs !== null && (!best || mtimeMs > best.mtimeMs)) best = { path, mtimeMs }
  }
  return best?.path ?? null
}

/** How much of a rollout is read at a time while looking for the end of its first line. */
const FIRST_LINE_CHUNK = 64 * 1024
/** How much of a rollout's first line (its session_meta, which carries the instructions) is read at most. */
const FIRST_LINE_MAX = 1 << 20

/**
 * Read only: the thread source a rollout's first line (its session_meta) records as `payload.thread_source`, null when
 * it names none, or when the line runs past FIRST_LINE_MAX (it can never be read whole, so it is told as naming none).
 * Undefined when that is unknown: the rollout is compressed (isCompressedRecord: it would have to be decompressed),
 * gone or unreadable, or its first line (read FIRST_LINE_CHUNK at a time) does not parse as JSON.
 */
export async function rolloutThreadSource(path: string): Promise<string | null | undefined> {
  if (isCompressedRecord(path)) return undefined
  let handle: FileHandle | null = null
  try {
    handle = await open(path, 'r')
    const pieces: Buffer[] = []
    let at = 0
    for (;;) {
      if (at >= FIRST_LINE_MAX) return null
      const chunk = Buffer.allocUnsafe(Math.min(FIRST_LINE_CHUNK, FIRST_LINE_MAX - at))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at)
      if (bytesRead === 0) break
      const nl = chunk.subarray(0, bytesRead).indexOf(NEWLINE)
      pieces.push(chunk.subarray(0, nl === -1 ? bytesRead : nl))
      if (nl !== -1) break
      at += bytesRead
    }
    const meta = JSON.parse(Buffer.concat(pieces).toString('utf8')) as { payload?: { thread_source?: unknown } } | null
    const source = meta?.payload?.thread_source
    return typeof source === 'string' ? source : null
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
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
