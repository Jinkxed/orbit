import { createReadStream } from 'node:fs'
import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isPlainRef } from '../../../shared/runs'
import { sessionStep, thoughtStep } from '../../../shared/thread'
import type { SessionStep } from '../../../shared/types'
import { isMissing } from '../../fsErrors'
import { parseJsonObject } from '../../jsonl'
import { parseCodexThread } from '../../outside/thread/codex'
import { COMPRESSED_SUFFIX, isCompressedRecord, isoAt, LineSplitter, readTailLines, streamCompressedLines, type RecordLine } from '../../outside/thread/tail'
import { OUTSIDE_STALE_AFTER_MS } from '../../../shared/status'
import type { BackgroundSpan, WorkPause } from '../types'
import { escapeRegExp, newestHeadline } from '../../../shared/text'
import { NEWLINE } from '../../byteLines'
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

export interface RolloutTurn {
  state: 'open' | 'ended' | 'aborted' | 'unstarted'
  step: SessionStep | null
}

/**
 * Read the latest turn lifecycle event and step from the rollout's tail. A truncated tail without an event or step
 * gets a wider read. A whole record with no lifecycle event is unstarted. Null when the rollout is gone.
 */
export async function rolloutLastTurn(path: string): Promise<RolloutTurn | null> {
  if (isCompressedRecord(path)) {
    // A compressed record is closed, but its last turn may have been interrupted.
    let state: RolloutTurn['state'] = 'unstarted'
    const read = await streamCompressedLines(path, (line) => {
      const event = lifecycle(line.text)
      if (event) state = event.kind === 'start' ? 'open' : event.aborted ? 'aborted' : 'ended'
    })
    return read ? { state, step: null } : null
  }
  const tail = await readTailLines(path, ROLLOUT_TAIL_BYTES)
  if (!tail) return null
  let turn = lastTurn(tail.lines)
  if (tail.truncated && !turn.event && turn.step === undefined) {
    const wide = await readTailLines(path, ROLLOUT_WIDE_BYTES)
    if (!wide) return null
    turn = lastTurn(wide.lines)
  }
  const state = turn.event?.kind === 'end' ? (turn.event.aborted ? 'aborted' : 'ended')
    : turn.event || tail.truncated ? 'open' : 'unstarted'
  return { state, step: state === 'open' ? thoughtStep(turn.step, turn.thought) : null }
}

/** The last turn's step while it remains open. */
export async function rolloutOpenTurn(path: string): Promise<{ step: SessionStep | null } | null> {
  if (isCompressedRecord(path)) return null
  const turn = await rolloutLastTurn(path)
  return turn?.state === 'open' ? { step: turn.step } : null
}

/**
 * The newest lifecycle event among a rollout's `lines` (null when none), the step after it (undefined when no line
 * after it yields a thread item), and what the turn's newest reasoning is about when nothing was written since
 * (newestThought).
 */
function lastTurn(lines: readonly RecordLine[]): { event: ReturnType<typeof lifecycle>; step: SessionStep | null | undefined; thought: string | null } {
  const thought = newestThought(lines)
  let step: SessionStep | null | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const event = lifecycle(line.text)
    if (event) return { event, step, thought }
    if (step !== undefined) continue
    const item = parseCodexThread([line]).items[0]
    if (item) step = item.kind === 'tools' ? sessionStep(item.calls.at(-1), null) : item.kind === 'assistant' ? sessionStep(null, item.text) : null
  }
  return { event: null, step, thought }
}

/**
 * The headline of the newest reasoning among a rollout's `lines` since its newest lifecycle event, when nothing was
 * written after it: no assistant text (its message item, or its `agent_message` event, which can land first), nor a
 * message of Chad's. Tool calls after it leave it standing. Null when there is none.
 */
function newestThought(lines: readonly RecordLine[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i]!.text
    if (lifecycle(text)) return null
    if (text.includes('"type":"reasoning"')) {
      const thought = reasoningHeadline(text)
      if (thought) return thought
    } else if (text.includes('"type":"message"')) {
      const item = parseCodexThread([lines[i]!]).items[0]
      if (item?.kind === 'assistant' || item?.kind === 'user') return null
    } else if (text.includes('"agent_message"') && eventType(parseJsonObject(text)) === 'agent_message') {
      return null
    }
  }
  return null
}

/**
 * What a rollout line's reasoning item is about, by its newest summary section (Codex writes one per bold heading, the
 * latest last): its headline (newestHeadline), or null for any other line and for reasoning Codex summarized as nothing.
 */
function reasoningHeadline(line: string): string | null {
  const o = parseJsonObject<{ type?: unknown; payload?: { type?: unknown; summary?: unknown } }>(line)
  if (o?.type !== 'response_item' || o.payload?.type !== 'reasoning' || !Array.isArray(o.payload.summary)) return null
  return newestHeadline((o.payload.summary as { text?: unknown }[]).map((part) => part?.text))
}

/**
 * Where a read of a rollout's turns (rolloutTurnSpans) stopped, for the next to go on from: the byte after its last whole
 * line, the turns that ended before it, the turn still open there (its start) and the last line's time.
 */
export interface RolloutTurnsRead {
  offset: number
  ended: BackgroundSpan[]
  open: string | null
  lastLine: string | null
  pauses: (WorkPause & { id: string })[]
}

/**
 * Read only: every turn of the plain rollout at `path` as a span its own record times (BackgroundSpan.ownRecord), from
 * its `task_started` to its `task_complete` or `turn_aborted` (at each line's time), oldest first, each named by the
 * rollout's file name and its start. A turn that never ended (Codex was stopped under it) and that a later one follows
 * ends at its last line before that one; a last turn with no end yet is open, with the rollout's last write (`mtimeMs`)
 * as its newest sign of life. Streamed a chunk at a time: only lifecycle lines are parsed, and every line's leading time
 * is read off its text. Codex only appends to a rollout, so a read goes on from where the last one stopped (`from`,
 * the `read` it returned), never reading a byte twice while a sub-agent's rollout grows. Null when the file is gone.
 */
export async function rolloutTurnSpans(
  path: string,
  mtimeMs: number,
  from?: RolloutTurnsRead,
): Promise<{ spans: BackgroundSpan[]; read: RolloutTurnsRead } | null> {
  const name = basename(path)
  const start = from?.offset ?? 0
  const spans: BackgroundSpan[] = [...(from?.ended ?? [])]
  let open: string | null = from?.open ?? null
  let lastLine: string | null = from?.lastLine ?? null
  let pauses = from?.pauses.map((p) => ({ ...p })) ?? []
  const close = (endedAt: string | null, lastAt?: string) => {
    spans.push({ id: `${name}@${open}`, startedAt: open!, endedAt, ...(lastAt ? { lastAt } : {}),
      ...(pauses.length ? { pauses: pauses.map(({ start, end }) => ({ start, end })) } : {}), ownRecord: true })
    open = null
    pauses = []
  }
  const lines = new LineSplitter(({ text }) => {
    const event = lifecycle(text)
    if (event?.at) {
      if (event.kind === 'start') {
        if (open !== null) close(lastLine ?? open)
        open = event.at
      } else if (open !== null) {
        const last = lastLine ?? open
        const abandoned = event.aborted && Date.parse(event.at) - Date.parse(last) >= OUTSIDE_STALE_AFTER_MS
        close(abandoned ? last : event.at)
      }
    } else if (open && text.includes('function_call') &&
        (pauses.some((p) => p.end === null) || /request_user_input|wait_agent|wait_for_session|sleep/.test(text))) {
      const line = parseJsonObject<{ timestamp?: string; payload?: { type?: string; name?: string; call_id?: string } }>(text)
      const item = line?.payload
      const at = Date.parse(line?.timestamp ?? '')
      if (item?.call_id && Number.isFinite(at)) {
        if (item.type === 'function_call' && /^(request_user_input|wait_agent|wait_for_session|sleep)$/.test(item.name ?? '')) {
          pauses.push({ id: item.call_id, start: at, end: null })
        } else if (item.type === 'function_call_output') {
          const pending = pauses.find((p) => p.id === item.call_id)
          if (pending) pending.end = at
        }
      }
    }
    lastLine = LINE_TIME_RE.exec(text)?.[1] ?? lastLine
  })
  try {
    for await (const chunk of createReadStream(path, { start, highWaterMark: ROLLOUT_TAIL_BYTES }) as AsyncIterable<Buffer>) lines.push(chunk)
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
  // The next read starts at the line not yet ended, which Codex may still be writing; this one reads it as it stands.
  const read: RolloutTurnsRead = { offset: start + lines.next, ended: [...spans], open, lastLine, pauses: pauses.map((p) => ({ ...p })) }
  lines.end()
  if (open !== null) close(null, new Date(mtimeMs).toISOString())
  return { spans, read }
}

/** A rollout line's time, which Codex writes first on every line. */
const LINE_TIME_RE = /^\{"timestamp":"([^"]+)"/

/** The lifecycle event a rollout line is, with its time (null when it has none that reads); null for any other line. */
function lifecycle(line: string): { kind: 'start' | 'end'; at: string | null; aborted: boolean; turnId?: string } | null {
  if (!line.includes('task_') && !line.includes('turn_aborted')) return null
  const o = parseJsonObject<{ type?: unknown; timestamp?: unknown; payload?: { type?: unknown; turn_id?: unknown } }>(line)
  const type = eventType(o)
  const kind = type === null ? undefined : LIFECYCLE[type]
  const id = o?.payload?.turn_id
  return kind ? { kind, at: isoAt(o!.timestamp), aborted: type === 'turn_aborted', ...(typeof id === 'string' ? { turnId: id } : {}) } : null
}

/** Identify the newest turn boundary without an app-server read. Its offset is stable while the rollout appends. */
export async function rolloutTurnMarker(path: string): Promise<{
  key: string; turnId?: string; completed: boolean
} | undefined> {
  if (isCompressedRecord(path)) return
  const tail = await readTailLines(path, 32 * 1024)
  const lines = tail?.lines ?? []
  for (let i = lines.length - 1; i >= 0; i--) {
    const { text, offset } = lines[i]!
    const marker = lifecycle(text)
    if (marker) return {
      key: `${offset}:${marker.kind}:${marker.aborted}:${marker.at ?? ''}:${marker.turnId ?? ''}`,
      turnId: marker.turnId,
      completed: marker.kind === 'end' && !marker.aborted,
    }
  }
}

/** The type of the `event_msg` a parsed rollout line holds; null for any other line. */
function eventType(o: { type?: unknown; payload?: { type?: unknown } } | null): string | null {
  const kind = o?.type === 'event_msg' ? o.payload?.type : undefined
  return typeof kind === 'string' ? kind : null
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
export function findRollout(threadId: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return lookupRollout(threadId, env)
}

async function lookupRollout(threadId: string, env: NodeJS.ProcessEnv, find?: (id: string) => Promise<string | null>, refresh = false): Promise<string | null> {
  if (!isPlainRef(threadId)) return null
  const home = codexHome(env)
  const key = `${home}\0${threadId}`
  // Only a plain rollout is remembered, used until it is gone (compressed, or moved by archiving). A compressed one stays
  // where it is when its thread is taken up again and Codex writes a plain rollout elsewhere, so it is searched for every
  // time: a scan of a session that moved must never read the old archive in its place.
  const known = found.get(key)
  if (!refresh && known && (await modified(known.path)) !== null) return codexHome(env) === home ? known.path : null
  found.delete(key)
  if (!find) {
    const missedAt = missed.get(key)
    if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return null
    missed.delete(key)
  }
  const best = await (find ? find(threadId) : newest((await rolloutsById(home)).get(threadId) ?? []))
  if (codexHome(env) !== home) return null
  if (!best && !find) missed.set(key, Date.now())
  if (best) {
    missed.delete(key)
    if (!isCompressedRecord(best)) found.set(key, { path: best })
  }
  return best
}

/**
 * Walks both rollout roots at most once for the current home and pass. With `reusePlain`, known plain files
 * take the stat-only shortcut before the lazy walk. A mismatched completion can bypass
 * the shortcut while still sharing this pass's walk. Misses live only as long as this finder.
 */
export function rolloutFinder(env: NodeJS.ProcessEnv = process.env, { reusePlain = false } = {}): (threadId: string, refresh?: boolean) => Promise<string | null> {
  let walk: { home: string; paths: Promise<Map<string, string[]>> } | undefined
  const find = async (threadId: string) => {
    if (!isPlainRef(threadId)) return null
    const home = codexHome(env)
    if (walk?.home !== home) walk = { home, paths: rolloutsById(home) }
    const path = await newest((await walk.paths).get(threadId) ?? [])
    return codexHome(env) === home ? path : null
  }
  return reusePlain ? (threadId, refresh) => lookupRollout(threadId, env, find, refresh) : find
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
