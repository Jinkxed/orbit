import type { FileHandle } from 'node:fs/promises'
import { versionAtLeast } from '../../../shared/models'
import { textLine } from '../../../shared/text'
import type { BackgroundJob } from '../../../shared/types'
import { parseJsonObject } from '../../jsonl'
import { NEWLINE } from '../../byteLines'
import { lineSplitter } from '../../lines'
import { serialByKey } from '../../serial'
import type { BackgroundSpan } from '../types'
import { blocks, textOf, type Block, type Entry } from './entry'
import { WAKEUP_JOB_ID } from './stopLoop'

/** A gap of more than this many unread bytes since the last scan is not read: the next read's tail window is scanned instead. */
export const MAX_GAP_BYTES = 16 * 1024 * 1024
/** A resumed scan reads what was written since in chunks of this size. */
export const SCAN_CHUNK_BYTES = 1024 * 1024
/** How many transcripts' scan state is kept; the oldest scanned is dropped first. */
const SCAN_CACHE_MAX = 500

/** The tools Claude stops a background job with; their input names the job. */
const STOP_TOOLS = new Set(['TaskStop', 'KillShell'])
export function stoppedJob(block: Block): string | null {
  if (block.type !== 'tool_use' || typeof block.name !== 'string' || !STOP_TOOLS.has(block.name)) return null
  const input = block.input as { task_id?: unknown; shell_id?: unknown } | null
  const id = input?.task_id ?? input?.shell_id
  return typeof id === 'string' ? id : null
}

/** The tool Claude schedules a loop with (/loop with an interval, or asked to): its input holds the prompt, its result its id. */
const LOOP_CREATE = 'CronCreate'
/** The tool Claude cancels a loop with; its input names the job (`id`). */
const LOOP_DELETE = 'CronDelete'
/**
 * The tool a loop that paces itself (/loop with no interval) schedules its next wakeup with, each firing; its input
 * holds the prompt, its result the wake time (`scheduledFor`, epoch ms), or `stopped` for a call with `stop: true`.
 */
const LOOP_WAKE = 'ScheduleWakeup'
/** A CronCreate job's prompt firing reaches the session as a user line the CLI writes with this wakeup source. */
const LOOP_FIRED = 'schedule_wakeup'
/**
 * How long after it was created a recurring CronCreate job expires: 30 days for a job created on claude LONG_EXPIRY_SINCE
 * or later, 7 days before it (as the CLI's docs say, and 2.1.319 tells Claude: "Auto-expires after 7 days"). The
 * version is the one that recorded the job's result (its line's `version`); a job whose version is unknown gets 30.
 */
export const LOOP_EXPIRY_MS = 30 * 24 * 3_600_000
export const OLD_LOOP_EXPIRY_MS = 7 * 24 * 3_600_000
export const LONG_EXPIRY_SINCE = '2.1.330'

/** A recurring job's lifetime under the claude version that created it (LOOP_EXPIRY_MS). */
export const loopExpiryMs = (version: unknown): number =>
  typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) && !versionAtLeast(version, LONG_EXPIRY_SINCE) ? OLD_LOOP_EXPIRY_MS : LOOP_EXPIRY_MS
/** A pending wakeup counts this long past its wake time, for the CLI to fire it and its turn to schedule the next. */
export const WAKE_GRACE_MS = 60_000
/** A finished job's report names it: `<task-id>…</task-id>` inside a `<task-notification>` block. */
const TASK_ID_RE = /<task-id>([\w-]+)<\/task-id>/g

/**
 * A job as the scan knows it, before its own records are read (see ./jobs). A shell's result carries no command, so it
 * keeps the id of the call that launched it (`launchId`), which ./jobs reads for its name only when it needs one.
 */
export type JobStart = Omit<BackgroundJob, 'activity'> & { launchId?: string }

/**
 * A loop call whose result is not read yet: a CronCreate or ScheduleWakeup, whose prompt names the loop its result
 * starts, or a CronDelete, whose result ends the job it names unless it is an error.
 */
type PendingCall = { tool: 'create' | 'wake'; prompt: string } | { tool: 'delete'; jobId: string }

/** What a scan of a transcript knows: its running jobs, and what it needs to start and end its loops. */
export interface JobScan {
  /** The running jobs, by id, in the order they started. */
  jobs: Map<string, JobStart>
  /** The loop calls whose result is not read yet, by call (tool use) id. */
  pendingCalls: Map<string, PendingCall>
  /** When each one-shot loop not fired yet is due (`nextFireAt`, epoch ms), by job id: the first firing after it ends it. */
  oneShots: Map<string, number>
  /**
   * When given, each job that ends with both its start and its end read (a loop's aside: waiting to fire is not work)
   * is added here: what the agent hours count of a session's finished background work.
   */
  ended?: BackgroundSpan[]
}

export const newJobScan = (): JobScan => ({ jobs: new Map(), pendingCalls: new Map(), oneShots: new Map() })

const copyScan = (scan: JobScan): JobScan => ({ jobs: new Map(scan.jobs), pendingCalls: new Map(scan.pendingCalls), oneShots: new Map(scan.oneShots) })

/**
 * A transcript line as the background scan reads it: an entry (a queued operation's content among its fields), plus a
 * tool's result, what woke the session for it (a scheduled prompt firing), and the claude version that wrote it.
 */
export type ScanEntry = Entry & { toolUseResult?: unknown; wakeupSource?: unknown; version?: unknown }

/**
 * Where a transcript's background-job scan stopped (the byte after its last whole line) and the jobs still running
 * there. Kept in memory: readClaudeHistory is a read of the provider's record with no database, so the state lives
 * beside the reader for the life of the process, and a restart scans the tail window again.
 */
interface ScanState {
  scannedTo: number
  scan: JobScan
}

const scans = new Map<string, ScanState>()

/**
 * Applies one parsed transcript line to the running jobs. A job starts with a tool result carrying `backgroundTaskId`
 * (a background shell), `isAsync` with `status: async_launched` and an `agentId` (a background subagent), `status:
 * async_launched` with a `taskId` and a `runId` (a dynamic workflow the Workflow tool launched, named by its
 * `workflowName`), or a job `id` with its `humanSchedule` and `recurring` (a loop CronCreate scheduled); a subagent
 * that reported back starts again when SendMessage resumes it (`resumedAgentId`, also written as `revivedAgentId`).
 * It ends with a `<task-notification>` naming it by `<task-id>` (any status: completed, failed, killed, stopped),
 * queued for the session or delivered as a system prompt, or when Claude stops it (TaskStop, KillShell; CronDelete
 * once its result is no error), which writes no notification. A CronCreate job also ends by itself (`until`,
 * loopUntil): a one-shot (`recurring: false`) once due, and at the first firing (a `schedule_wakeup` line) at or after
 * its `nextFireAt`, since the CLI deletes it then; a recurring one when it expires. A ScheduleWakeup result starts or
 * moves on the session's self-paced loop (wokeUp). Only the session's own lines count: sidechain lines and text quoted
 * inside a tool result never start or end a job. A subagent is named by its description, a loop by the prompt its call
 * scheduled; a shell keeps the id of its launching call, which names it later (./jobs). A job started when its result
 * was written.
 */
export function applyEntry(e: ScanEntry, scan: JobScan): void {
  if (e.isSidechain) return
  const at = timeOf(e)
  if (e.type === 'user') {
    const result = blocks(e.message?.content).find((b) => b.type === 'tool_result')
    if (result) {
      const callId = typeof result.tool_use_id === 'string' ? result.tool_use_id : undefined
      const call = callId === undefined ? undefined : scan.pendingCalls.get(callId)
      if (call) scan.pendingCalls.delete(callId!)
      // A CronDelete ends its job once it worked: one declined or failed (an error result) leaves the job running.
      if (call?.tool === 'delete') {
        if (result.is_error !== true) end(call.jobId, scan, at)
        return
      }
      const prompt = call?.prompt
      if (wokeUp(e.toolUseResult, prompt, at, scan)) return
      const started = startedJob(e.toolUseResult, prompt)
      if (!started || scan.jobs.has(started.id)) return
      const { dueAt, ...job } = started
      const launchId = job.kind === 'shell' ? callId : undefined
      const until = job.kind === 'loop' ? loopUntil(dueAt, at, e.version) : undefined
      scan.jobs.set(job.id, { ...job, startedAt: at, ...(until ? { until } : {}), ...(launchId ? { launchId } : {}) })
      if (dueAt !== undefined) scan.oneShots.set(job.id, dueAt)
      return
    }
    if (e.wakeupSource === LOOP_FIRED && at !== null) endFired(at, scan)
    endNotified(textOf(e.message?.content), scan, at)
  } else if (e.type === 'queue-operation' && typeof e.content === 'string') {
    endNotified(e.content, scan, at)
  } else if (e.type === 'assistant') {
    for (const b of blocks(e.message?.content)) {
      if (b.type !== 'tool_use' || typeof b.name !== 'string') continue
      const input = (b.input ?? {}) as { id?: unknown; prompt?: unknown }
      if (b.name === LOOP_CREATE || b.name === LOOP_WAKE) {
        if (typeof b.id === 'string' && typeof input.prompt === 'string') scan.pendingCalls.set(b.id, { tool: b.name === LOOP_CREATE ? 'create' : 'wake', prompt: input.prompt })
        continue
      }
      if (b.name === LOOP_DELETE) {
        if (typeof b.id === 'string' && typeof input.id === 'string') scan.pendingCalls.set(b.id, { tool: 'delete', jobId: input.id })
        continue
      }
      const named = stoppedJob(b)
      if (typeof named === 'string') end(named, scan, at)
    }
  }
}

/**
 * When a CronCreate job ends by itself (BackgroundJob.until): a one-shot WAKE_GRACE_MS after it is due, for the CLI to
 * fire it; otherwise (recurring, or due when unknown) when it expires, loopExpiryMs (by the claude version that
 * created it) after it started, or after now when its start does not read.
 */
function loopUntil(dueAt: number | undefined, startedAt: string | null, version: unknown): string {
  if (dueAt !== undefined) return new Date(dueAt + WAKE_GRACE_MS).toISOString()
  return new Date((startedAt === null ? Date.now() : Date.parse(startedAt)) + loopExpiryMs(version)).toISOString()
}

/** When a line was written (its ISO timestamp); null when it has none that reads. */
const timeOf = (e: ScanEntry): string | null => (typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? e.timestamp : null)

/**
 * Applies a ScheduleWakeup result, if this is one: a wakeup scheduled (re)starts the session's self-paced loop, named
 * by its prompt (else the name it had) and counted until its wake time (WAKE_GRACE_MS on); a stop ends it. Returns
 * whether it was one.
 */
function wokeUp(result: unknown, prompt: string | undefined, at: string | null, scan: JobScan): boolean {
  const r = (result ?? {}) as { scheduledFor?: unknown; clampedDelaySeconds?: unknown; stopped?: unknown }
  if (typeof r.scheduledFor !== 'number' || typeof r.clampedDelaySeconds !== 'number') return false
  if (r.stopped === true) {
    end(WAKEUP_JOB_ID, scan, at)
    return true
  }
  const known = scan.jobs.get(WAKEUP_JOB_ID)
  // Deleted and set again, so the loop orders as the newest scheduled.
  scan.jobs.delete(WAKEUP_JOB_ID)
  scan.jobs.set(WAKEUP_JOB_ID, {
    id: WAKEUP_JOB_ID,
    kind: 'loop',
    name: textLine(prompt) ?? known?.name ?? null,
    startedAt: known?.startedAt ?? at,
    until: new Date(r.scheduledFor + WAKE_GRACE_MS).toISOString(),
  })
  return true
}

/**
 * The job a tool result starts or resumes in the background, its kind, the name it gives (a loop's, from the prompt
 * its call scheduled), for a loop that fires once, when it is due (when its result says), and for a workflow, its run
 * id; or null.
 */
function startedJob(
  result: unknown,
  loopPrompt: string | undefined,
): { id: string; kind: JobStart['kind']; name: string | null; dueAt?: number; runId?: string } | null {
  const r = (result ?? {}) as {
    backgroundTaskId?: unknown
    isAsync?: unknown
    status?: unknown
    agentId?: unknown
    description?: unknown
    taskId?: unknown
    runId?: unknown
    workflowName?: unknown
    resumedAgentId?: unknown
    revivedAgentId?: unknown
    id?: unknown
    humanSchedule?: unknown
    recurring?: unknown
    nextFireAt?: unknown
  }
  const id = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
  const shell = id(r.backgroundTaskId)
  if (shell) return { id: shell, kind: 'shell', name: null }
  if (r.isAsync === true && r.status === 'async_launched' && id(r.agentId)) return { id: id(r.agentId)!, kind: 'agent', name: textLine(r.description) }
  const workflow = r.status === 'async_launched' ? id(r.taskId) : null
  const runId = id(r.runId)
  if (workflow && runId) return { id: workflow, kind: 'workflow', name: textLine(r.workflowName), runId }
  if (id(r.id) && typeof r.humanSchedule === 'string' && typeof r.recurring === 'boolean') {
    const when = !r.recurring && typeof r.nextFireAt === 'number' ? { dueAt: r.nextFireAt } : {}
    return { id: id(r.id)!, kind: 'loop', name: textLine(loopPrompt), ...when }
  }
  const resumed = id(r.resumedAgentId) ?? id(r.revivedAgentId)
  return resumed ? { id: resumed, kind: 'agent', name: null } : null
}

/** Ends a job at `at` (ISO; null when the line has no time): it no longer runs, nor waits to fire. */
function end(id: string, scan: JobScan, at: string | null): void {
  const job = scan.jobs.get(id)
  if (scan.ended && job && job.kind !== 'loop' && job.startedAt !== null && at !== null) scan.ended.push({ id: `${id}@${job.startedAt}`, startedAt: job.startedAt, endedAt: at })
  scan.jobs.delete(id)
  scan.oneShots.delete(id)
}

/** Ends, at `at`, every job a task-notification in this text names. */
function endNotified(text: string, scan: JobScan, at: string | null): void {
  if (text.includes('<task-notification>')) for (const m of text.matchAll(TASK_ID_RE)) end(m[1]!, scan, at)
}

/** A scheduled prompt fired at `at` (ISO): every one-shot loop due by then has run, and the CLI deleted it. */
function endFired(at: string, scan: JobScan): void {
  const firedAt = Date.parse(at)
  for (const [id, dueAt] of scan.oneShots) if (dueAt <= firedAt) end(id, scan, at)
}

/** Whether a raw line can start or end a job; only those are parsed when a resumed scan reads new bytes. */
const mayMatter = (line: string): boolean =>
  line.includes('backgroundTaskId') ||
  line.includes('async_launched') ||
  line.includes('AgentId"') ||
  line.includes('<task-notification>') ||
  line.includes('"TaskStop"') ||
  line.includes('"KillShell"') ||
  line.includes(`"name":"${LOOP_CREATE}"`) ||
  line.includes(`"name":"${LOOP_DELETE}"`) ||
  line.includes(`"name":"${LOOP_WAKE}"`) ||
  line.includes('"humanSchedule"') ||
  line.includes('"scheduledFor"') ||
  line.includes(`"${LOOP_FIRED}"`)

/** The running jobs of a scan, in the order they started. */
const running = (scan: JobScan): JobStart[] => [...scan.jobs.values()]

/** Keeps a scan's state as the newest, dropping the oldest when the cache is full; returns its running jobs. */
function keep(path: string, state: ScanState): JobStart[] {
  scans.delete(path)
  scans.set(path, state)
  if (scans.size > SCAN_CACHE_MAX) scans.delete(scans.keys().next().value!)
  return running(state.scan)
}

/**
 * How this read of a transcript counts its background jobs. Null: the last scan can resume, so `resumeScan` reads only
 * what was written since. Otherwise (never scanned, evicted, replaced by a smaller file, or grown by more than
 * MAX_GAP_BYTES since) a scan to fill with `applyEntry` from the tail window the caller already read, then hand to
 * `finishTailScan`: empty for a new or replaced file, the jobs known before a gap otherwise.
 */
export function tailScan(path: string, size: number): JobScan | null {
  const known = scans.get(path)
  if (!known || size < known.scannedTo) return newJobScan()
  return size - known.scannedTo <= MAX_GAP_BYTES ? null : copyScan(known.scan)
}

/**
 * Records a tail-window scan that stopped at `scannedTo` (the byte after its last whole line, or the window's start when
 * it held no whole line, so the line it cuts is not taken as read); returns its running jobs.
 */
export const finishTailScan = (path: string, scannedTo: number, scan: JobScan): JobStart[] => keep(path, { scannedTo, scan })

/** Resumed scans of one transcript, one at a time, so two reads never apply the same bytes at once. */
const resumingOneAtATime = serialByKey<string>()

/**
 * Read only: resumes the last scan of a transcript (tailScan returned null), reading what was written since in
 * SCAN_CHUNK_BYTES chunks up to the last whole line (a line still being written waits for the next scan). Scans of one
 * transcript run one after another, each from where the last stopped; nothing is read when the file has not grown past
 * it, and a scan never moves it back. Returns the jobs still running.
 */
export function resumeScan(path: string, handle: FileHandle, size: number): Promise<JobStart[]> {
  return resumingOneAtATime(path, () => resume(path, handle, size))
}

async function resume(path: string, handle: FileHandle, size: number): Promise<JobStart[]> {
  const state = scans.get(path)
  if (!state) return [] // evicted meanwhile: the next read scans its tail
  if (size <= state.scannedTo) return keep(path, state)
  const split = lineSplitter((line) => {
    // A loop result is known by its call id, so read every tool result while one is pending.
    if (!mayMatter(line) && !(state.scan.pendingCalls.size > 0 && line.includes('"tool_result"'))) return
    const e = parseJsonObject<ScanEntry>(line)
    if (e) applyEntry(e, state.scan)
  })
  let scannedTo = state.scannedTo
  let at = state.scannedTo
  while (at < size) {
    const chunk = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, size - at))
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, at)
    if (bytesRead === 0) break // cut shorter since its stat
    const bytes = chunk.subarray(0, bytesRead)
    split(bytes)
    const newline = bytes.lastIndexOf(NEWLINE)
    if (newline !== -1) scannedTo = at + newline + 1
    at += bytesRead
  }
  // Do not flush a partial line. The next scan reads it again from its first byte.
  state.scannedTo = scannedTo
  // A tail scan that replaced this state meanwhile stands; this one only updated the state it read.
  return scans.get(path) === state ? keep(path, state) : running(state.scan)
}
