import type { FileHandle } from 'node:fs/promises'
import { oneLine } from '../../../shared/text'
import type { BackgroundJob } from '../../../shared/types'
import { parseJsonObject } from '../../jsonl'
import { blocks, NEWLINE, textOf, type Entry } from './history'

/** A gap of more than this many unread bytes since the last scan is not read: the next read's tail window is scanned instead. */
export const MAX_GAP_BYTES = 16 * 1024 * 1024
/** A resumed scan reads what was written since in chunks of this size. */
export const SCAN_CHUNK_BYTES = 1024 * 1024
/** How many transcripts' scan state is kept; the oldest scanned is dropped first. */
const SCAN_CACHE_MAX = 500
/** A job's name is one line of at most this many characters. */
export const JOB_NAME_MAX = 120

/** The tools Claude stops a background job with; their input names the job. */
const STOP_TOOLS = new Set(['TaskStop', 'KillShell'])
/** A finished job's report names it: `<task-id>…</task-id>` inside a `<task-notification>` block. */
const TASK_ID_RE = /<task-id>([\w-]+)<\/task-id>/g

/**
 * A job as the scan knows it, before its own records are read (see ./jobs). A shell's result carries no command, so it
 * keeps the id of the call that launched it (`launchId`), which ./jobs reads for its name only when it needs one.
 */
export type JobStart = Omit<BackgroundJob, 'activity'> & { launchId?: string }

/** A transcript's running jobs, by id, in the order they started. */
export type JobScan = Map<string, JobStart>

export const newJobScan = (): JobScan => new Map()

/** Text as a job's name: one line of at most JOB_NAME_MAX characters; null when it is not text or is empty. */
export const jobLine = (text: unknown): string | null => (typeof text === 'string' && oneLine(text, JOB_NAME_MAX)) || null

/** A transcript line as the background scan reads it: an entry (a queued operation's content among its fields), plus a tool's result. */
export type ScanEntry = Entry & { toolUseResult?: unknown }

/**
 * Where a transcript's background-job scan stopped (the byte after its last whole line) and the jobs still running
 * there. Kept in memory: readClaudeHistory is a read of the provider's record with no database, so the state lives
 * beside the reader for the life of the process, and a restart scans the tail window again.
 */
interface ScanState {
  scannedTo: number
  pending: JobScan
}

const scans = new Map<string, ScanState>()

/**
 * Applies one parsed transcript line to the running jobs. A job starts with a tool result carrying `backgroundTaskId`
 * (a background shell) or `isAsync` with `status: async_launched` and an `agentId` (a background subagent); a subagent
 * that reported back starts again when SendMessage resumes it (`resumedAgentId`, also written as `revivedAgentId`). It ends
 * with a `<task-notification>` naming it by `<task-id>` (any status: completed, failed, killed), queued for the session
 * or delivered as a system prompt, or when Claude stops it (TaskStop, KillShell), which writes no notification. Only
 * the session's own lines count: sidechain lines and text quoted inside a tool result never start or end a job. A
 * subagent is named by its description; a shell keeps the id of its launching call, which names it later (./jobs). A
 * job started when its result was written.
 */
export function applyEntry(e: ScanEntry, pending: JobScan): void {
  if (e.isSidechain) return
  if (e.type === 'user') {
    const result = blocks(e.message?.content).find((b) => b.type === 'tool_result')
    if (result) {
      const started = startedJob(e.toolUseResult)
      if (!started || pending.has(started.id)) return
      const startedAt = typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? e.timestamp : null
      const launchId = started.kind === 'shell' && typeof result.tool_use_id === 'string' ? result.tool_use_id : undefined
      pending.set(started.id, { ...started, startedAt, ...(launchId ? { launchId } : {}) })
      return
    }
    endNotified(textOf(e.message?.content), pending)
  } else if (e.type === 'queue-operation' && typeof e.content === 'string') {
    endNotified(e.content, pending)
  } else if (e.type === 'assistant') {
    for (const b of blocks(e.message?.content)) {
      if (b.type !== 'tool_use' || typeof b.name !== 'string' || !STOP_TOOLS.has(b.name)) continue
      const input = (b.input ?? {}) as { task_id?: unknown; shell_id?: unknown }
      const id = typeof input.task_id === 'string' ? input.task_id : typeof input.shell_id === 'string' ? input.shell_id : null
      if (id) pending.delete(id)
    }
  }
}

/** The job a tool result starts or resumes in the background, its kind, and the name it gives; or null. */
function startedJob(result: unknown): { id: string; kind: JobStart['kind']; name: string | null } | null {
  const r = (result ?? {}) as {
    backgroundTaskId?: unknown
    isAsync?: unknown
    status?: unknown
    agentId?: unknown
    description?: unknown
    resumedAgentId?: unknown
    revivedAgentId?: unknown
  }
  const id = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
  const shell = id(r.backgroundTaskId)
  if (shell) return { id: shell, kind: 'shell', name: null }
  if (r.isAsync === true && r.status === 'async_launched' && id(r.agentId)) return { id: id(r.agentId)!, kind: 'agent', name: jobLine(r.description) }
  const resumed = id(r.resumedAgentId) ?? id(r.revivedAgentId)
  return resumed ? { id: resumed, kind: 'agent', name: null } : null
}

/** Ends every job a task-notification in this text names. */
function endNotified(text: string, pending: JobScan): void {
  if (text.includes('<task-notification>')) for (const m of text.matchAll(TASK_ID_RE)) pending.delete(m[1]!)
}

/** Whether a raw line can start or end a job; only those are parsed when a resumed scan reads new bytes. */
const mayMatter = (line: string): boolean =>
  line.includes('backgroundTaskId') ||
  line.includes('async_launched') ||
  line.includes('AgentId"') ||
  line.includes('<task-notification>') ||
  line.includes('"TaskStop"') ||
  line.includes('"KillShell"')

/** The running jobs of a scan, in the order they started. */
const running = (scan: JobScan): JobStart[] => [...scan.values()]

/** Keeps a scan's state as the newest, dropping the oldest when the cache is full; returns its running jobs. */
function keep(path: string, state: ScanState): JobStart[] {
  scans.delete(path)
  scans.set(path, state)
  if (scans.size > SCAN_CACHE_MAX) scans.delete(scans.keys().next().value!)
  return running(state.pending)
}

/**
 * How this read of a transcript counts its background jobs. Null: the last scan can resume, so `resumeScan` reads only
 * what was written since. Otherwise (never scanned, evicted, replaced by a smaller file, or grown by more than
 * MAX_GAP_BYTES since) a set to fill with `applyEntry` from the tail window the caller already read, then hand to
 * `finishTailScan`: empty for a new or replaced file, the jobs known before a gap otherwise.
 */
export function tailScan(path: string, size: number): JobScan | null {
  const known = scans.get(path)
  if (!known || size < known.scannedTo) return newJobScan()
  return size - known.scannedTo <= MAX_GAP_BYTES ? null : new Map(known.pending)
}

/**
 * Records a tail-window scan that stopped at `scannedTo` (the byte after its last whole line, or the window's start when
 * it held no whole line, so the line it cuts is not taken as read); returns its running jobs.
 */
export const finishTailScan = (path: string, scannedTo: number, pending: JobScan): JobStart[] => keep(path, { scannedTo, pending })

/** Each transcript's resumed scan in flight: one at a time per path, so two reads never apply the same bytes at once. */
const resuming = new Map<string, Promise<unknown>>()

/**
 * Read only: resumes the last scan of a transcript (tailScan returned null), reading what was written since in
 * SCAN_CHUNK_BYTES chunks up to the last whole line (a line still being written waits for the next scan). Scans of one
 * transcript run one after another, each from where the last stopped; nothing is read when the file has not grown past
 * it, and a scan never moves it back. Returns the jobs still running.
 */
export function resumeScan(path: string, handle: FileHandle, size: number): Promise<JobStart[]> {
  const run = (resuming.get(path) ?? Promise.resolve()).then(() => resume(path, handle, size))
  const settled = run.catch(() => {})
  resuming.set(path, settled)
  void settled.then(() => {
    if (resuming.get(path) === settled) resuming.delete(path)
  })
  return run
}

async function resume(path: string, handle: FileHandle, size: number): Promise<JobStart[]> {
  const state = scans.get(path)
  if (!state) return [] // evicted meanwhile: the next read scans its tail
  if (size <= state.scannedTo) return keep(path, state)
  let carry = Buffer.alloc(0)
  let at = state.scannedTo
  while (at < size) {
    const chunk = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, size - at))
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, at)
    if (bytesRead === 0) break // cut shorter since its stat
    at += bytesRead
    const bytes = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead)
    const end = bytes.lastIndexOf(NEWLINE) + 1
    for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
      if (!mayMatter(line)) continue
      const e = parseJsonObject<ScanEntry>(line)
      if (e) applyEntry(e, state.pending)
    }
    carry = Buffer.from(bytes.subarray(end))
  }
  state.scannedTo = at - carry.length
  // A tail scan that replaced this state meanwhile stands; this one only updated the state it read.
  return scans.get(path) === state ? keep(path, state) : running(state.pending)
}
