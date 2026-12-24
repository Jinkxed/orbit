import { lstat, open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isMissing } from '../../fsErrors'
import { textLine } from '../../../shared/text'
import { claudeToolCall, sessionStep } from '../../../shared/thread'
import type { BackgroundJob, SessionStep } from '../../../shared/types'
import { parseJsonObject } from '../../jsonl'
import { NEWLINE } from '../../byteLines'
import { readLinesFrom, readTailLines, type RecordLine } from '../../outside/thread/tail'
import { mapLimited } from '../../skills/common'
import type { JobStart } from './background'
import { blocks, type Entry } from './entry'

/** A running agent's latest step is first looked for in this much of its transcript's tail, then once in ACTIVITY_WIDE_BYTES. */
export const ACTIVITY_TAIL_BYTES = 64 * 1024
const ACTIVITY_WIDE_BYTES = 1024 * 1024
/** A shell's launching call is looked for this far back in the session's transcript, in LAUNCH_CHUNK_BYTES steps. */
const LAUNCH_SCAN_BYTES = 16 * 1024 * 1024
const LAUNCH_CHUNK_BYTES = 1024 * 1024
/** An agent whose metadata had no description yet is looked up again no sooner than this. */
export const META_RETRY_MS = 5_000
/** How many entries each cache keeps; the oldest read is dropped first. */
const CACHE_MAX = 200

/** An agent id (or a workflow's run id) as the CLI writes it: a file name part, never a path. */
const AGENT_ID_RE = /^[\w-]+$/
/** An agent's transcript among a workflow's records (beside its `.meta.json` and `.prefix.json`). */
/** A subagent's transcript as the CLI names it (`agent-<id>.jsonl`), in a session's subagents folder or a workflow's. */
export const AGENT_RECORD_RE = /^agent-[\w-]+\.jsonl$/

/**
 * Each agent transcript's latest step, by path: the size and mtime it was read at, and `next`, the byte after the last
 * whole line read, so the next read reads only what was written since.
 */
const activities = new Map<string, { size: number; mtimeMs: number; next: number; activity: NonNullable<BackgroundJob['activity']> }>()
/** Agents' names from their metadata, by path (a name never changes once written), and when a lookup last found none. */
const names = new Map<string, string>()
const nameMisses = new Map<string, number>()
/** Shells' names from their launching calls, by transcript and call id; null when the call was not found. */
const launches = new Map<string, string | null>()

export const remember = <K, V>(cache: Map<K, V>, key: K, value: V, max = CACHE_MAX): void => {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > max) cache.delete(cache.keys().next().value!)
}

/** The folder a session keeps its subagents' records in: `<transcript without .jsonl>/subagents`. */
const sessionRecordDir = (transcriptPath: string): string => transcriptPath.replace(/\.jsonl$/, '')
export const subagentsDir = (transcriptPath: string): string => join(sessionRecordDir(transcriptPath), 'subagents')

export const SUBAGENT_ID_PART_RE = /^(?!\.\.?$)[\w.:-]+$/

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}

/** A session-owned directory. Check each component below the transcript's parent so links are never followed here. */
export async function subagentDirectory(transcriptPath: string, run?: string): Promise<string | null> {
  const root = subagentsDir(transcriptPath)
  if (!(await isDirectory(sessionRecordDir(transcriptPath))) || !(await isDirectory(root))) return null
  if (run === undefined) return root
  if (!SUBAGENT_ID_PART_RE.test(run)) return null
  const workflows = join(root, 'workflows')
  const folder = join(workflows, run)
  return (await isDirectory(workflows)) && (await isDirectory(folder)) ? folder : null
}

/** A session's subagent transcripts, direct first, then by workflow run, each folder's in name order. */
export async function subagentRecords(transcriptPath: string): Promise<string[]> {
  const root = await subagentDirectory(transcriptPath)
  if (!root) return []
  const entries = async (folder: string) => {
    try {
      return await readdir(folder, { withFileTypes: true })
    } catch (err) {
      if (isMissing(err)) return []
      throw err
    }
  }
  const agents = async (folder: string): Promise<string[]> =>
    (await entries(folder)).filter((e) => e.isFile() && AGENT_RECORD_RE.test(e.name)).map((e) => join(folder, e.name)).sort()

  const workflows = join(root, 'workflows')
  const runs = (await isDirectory(workflows))
    ? (await entries(workflows)).filter((e) => e.isDirectory() && SUBAGENT_ID_PART_RE.test(e.name)).map((e) => e.name).sort()
    : []
  return [...(await agents(root)), ...(await mapLimited(runs, 16, (run) => agents(join(workflows, run)))).flat()]
}

/**
 * Read only: the running jobs a transcript's scan found (./background), named where they can be and, for an agent,
 * with its latest step. An agent the scan could not name (one SendMessage resumed) takes its metadata's description
 * (`subagents/agent-<id>.meta.json`, looked up again a few seconds after a miss); a shell takes its launching call's
 * description, else its command on one line, read from the transcript only when the scan saw no name. A job nothing
 * names keeps `name: null`, so a later read can still name it. An agent's latest step is read from
 * `subagents/agent-<id>.jsonl`: its tail the first time, then only what was written since. A workflow's is its newest
 * written agent's, among `subagents/workflows/<runId>/agent-*.jsonl`; its name is the one its launch gave.
 */
export async function describeJobs(transcriptPath: string, starts: readonly JobStart[], now = Date.now()): Promise<BackgroundJob[]> {
  const dir = subagentsDir(transcriptPath)
  return Promise.all(
    starts.map(async ({ launchId, ...job }): Promise<BackgroundJob> => {
      const agent = job.kind === 'agent' && AGENT_ID_RE.test(job.id)
      const name =
        job.name ??
        (agent ? await metaName(join(dir, `agent-${job.id}.meta.json`), now) : launchId ? await launchName(transcriptPath, launchId) : null)
      const runId = job.kind === 'workflow' && job.runId !== undefined && AGENT_ID_RE.test(job.runId) ? job.runId : null
      const activity = agent ? await latestStep(join(dir, `agent-${job.id}.jsonl`)) : runId ? await newestAgentStep(join(dir, 'workflows', runId)) : null
      return { ...job, name, activity }
    }),
  )
}

/**
 * The latest step of a workflow's agent written most recently (latestStep), from the agents' transcripts in its folder;
 * null while it has none (no agent started yet) or the folder cannot be read.
 */
async function newestAgentStep(runDir: string): Promise<BackgroundJob['activity']> {
  let records: string[]
  try {
    records = (await readdir(runDir)).filter((name) => AGENT_RECORD_RE.test(name)).map((name) => join(runDir, name))
  } catch {
    return null
  }
  // One gone since the listing is skipped.
  const written = await Promise.all(records.map((path) => stat(path).then((s) => ({ path, mtimeMs: s.mtimeMs }), () => null)))
  let newest: { path: string; mtimeMs: number } | null = null
  for (const w of written) if (w && (!newest || w.mtimeMs > newest.mtimeMs)) newest = w
  return newest ? latestStep(newest.path) : null
}

/** The description an agent's metadata gives it, or null when it has none (yet) or cannot be read. */
async function metaName(path: string, now: number): Promise<string | null> {
  const known = names.get(path)
  if (known) return known
  const missed = nameMisses.get(path)
  if (missed !== undefined && now - missed < META_RETRY_MS) return null
  let name: string | null = null
  try {
    name = textLine(parseJsonObject<{ description?: unknown }>(await readFile(path, 'utf8'))?.description)
  } catch {
    // Not written yet, or unreadable: a miss like any other.
  }
  if (name) {
    remember(names, path, name)
    nameMisses.delete(path)
  } else remember(nameMisses, path, now)
  return name
}

/**
 * A shell's name from the call that launched it: its description, else its command on one line; null when the call is
 * not within LAUNCH_SCAN_BYTES of the transcript's end. Found or not, the answer is kept (the call never moves).
 */
async function launchName(transcriptPath: string, launchId: string): Promise<string | null> {
  const key = `${transcriptPath}\0${launchId}`
  if (launches.has(key)) return launches.get(key)!
  let name: string | null = null
  try {
    const line = await lineHolding(transcriptPath, Buffer.from(`"id":"${launchId}"`))
    const call = blocks(parseJsonObject<Entry>(line)?.message?.content).find((b) => b.type === 'tool_use' && b.id === launchId)
    const input = (call?.input ?? {}) as { description?: unknown; command?: unknown }
    name = textLine(input.description) ?? textLine(input.command)
  } catch {
    return null // unreadable now: tried again on the next read
  }
  remember(launches, key, name)
  return name
}

/** The newest whole line of a file holding `needle`, read back from its end in chunks; null when none does. */
async function lineHolding(path: string, needle: Buffer): Promise<string | null> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const floor = Math.max(0, size - LAUNCH_SCAN_BYTES)
    // Chunks overlap by the needle's length, so one cut by a chunk's edge is still found whole.
    for (let end = size; end > floor; end -= LAUNCH_CHUNK_BYTES) {
      const start = Math.max(floor, end - LAUNCH_CHUNK_BYTES - needle.length)
      const buf = Buffer.allocUnsafe(end - start)
      const { bytesRead } = await handle.read(buf, 0, buf.length, start)
      const chunk = buf.subarray(0, bytesRead)
      const at = chunk.lastIndexOf(needle)
      if (at === -1) continue
      const from = chunk.lastIndexOf(NEWLINE, at) + 1
      const to = chunk.indexOf(NEWLINE, at)
      // A line longer than a chunk is not read whole: such a call is left unnamed.
      if ((from === 0 && start > 0) || to === -1) return null
      return chunk.subarray(from, to).toString('utf8')
    }
    return null
  } finally {
    await handle.close()
  }
}

/**
 * An agent's latest step from its transcript: its last tool call (as a thread shows one) or line of text, and when the
 * transcript was last written. The first read looks in its tail (once more in a wider window when that holds none);
 * later reads read only the whole lines written since, keeping the step before when they hold none. Null when it has
 * no transcript (not written yet, or unreadable); one with no step yet has both null.
 */
export async function latestStep(path: string): Promise<BackgroundJob['activity']> {
  let size: number
  let mtimeMs: number
  try {
    ;({ size, mtimeMs } = await stat(path))
  } catch {
    return null
  }
  const known = activities.get(path)
  if (known && known.size === size && known.mtimeMs === mtimeMs) return known.activity
  let step: SessionStep | null
  let next: number
  try {
    // A transcript replaced by a smaller one, or grown past the wide window since, is read from its tail again.
    if (known && size >= known.next && size - known.next <= ACTIVITY_WIDE_BYTES) {
      const read = await readLinesFrom(path, known.next)
      if (!read) return null
      step = newestStep(read.lines) ?? known.activity
      next = read.next
    } else {
      let tail = await readTailLines(path, ACTIVITY_TAIL_BYTES)
      if (tail?.truncated && !newestStep(tail.lines)) tail = await readTailLines(path, ACTIVITY_WIDE_BYTES)
      if (!tail) return null
      step = newestStep(tail.lines)
      next = endOfWholeLines(tail.lines, tail.from)
    }
  } catch {
    return null
  }
  const activity = { tool: step?.tool ?? null, text: step?.text ?? null, at: new Date(mtimeMs).toISOString() }
  remember(activities, path, { size, mtimeMs, next, activity })
  return activity
}

/** Where the whole lines read end: after the last line, unless it does not parse (still being written), then at its start. */
function endOfWholeLines(lines: RecordLine[], from: number): number {
  const last = lines.at(-1)
  if (!last) return from
  return parseJsonObject(last.text) ? last.offset + Buffer.byteLength(last.text) + 1 : last.offset
}

/** The newest step among these lines; null when none holds one. */
function newestStep(lines: RecordLine[]): SessionStep | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const step = stepOf(parseJsonObject<Entry>(lines[i]!.text))
    if (step) return step
  }
  return null
}

/** An assistant line's last tool call or text, as a step; null for any other line. */
export function stepOf(e: Entry | null): SessionStep | null {
  if (e?.type !== 'assistant') return null
  const content = blocks(e.message?.content)
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i]!
    if (b.type === 'tool_use' && typeof b.name === 'string') return sessionStep(claudeToolCall(b.name, b.input), null)
    const said = b.type === 'text' ? sessionStep(null, b.text) : null
    if (said) return said
  }
  return null
}
