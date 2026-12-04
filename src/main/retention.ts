import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToEventLoop, setTimeout as sleep } from 'node:timers/promises'
import { SAVED_PATH_FRAGMENT, savedIdsIn } from '../shared/attachments'
import { errorMessage } from '../shared/errors'
import { savedId } from './attachments'
import { isMissing } from './fsErrors'
import { attachmentsDir } from './paths'
import { attachmentRefsAmong, getOrSetAttachmentRefsSince, messagesNaming, noteAttachmentRefs } from './store/attachmentRefs'
import { transaction } from './store/db'
import { clearConsumedText } from './store/followups'
import { pruneScans } from './store/scans'

/** The window: how long dead data is kept. What is exactly this old stays, anything older goes. The one window of every rule below. */
export const RETENTION_MS = 90 * 24 * 3_600_000
/** How long after the launch's start the pass waits, so the first paint and the renderer's first calls never share a turn with it. */
const RETENTION_DELAY_MS = 10_000
/**
 * How many events one read for what names a file visits before the main process gets a turn. A slice of 2,000 measured
 * 0.9 ms with 1 KB payloads and 2.2 ms with 6 KB ones (2026-12-03, a synthetic table of 200,000 events, cache warm), so
 * reading the whole history never holds a frame.
 */
export const EVENTS_PER_SLICE = 2_000
/**
 * The retention pass: once per launch, Orbit stops carrying three kinds of data nothing reads any more (Chad's call: no
 * tombstones, no archive). The aim is a data folder that does not grow with dead data, not erasure: SQLite keeps cleared
 * bytes in free pages until it reuses them. Events, runs, sessions, tickets and todos are never touched.
 *
 * 1. What the agent and its app wrote of a consumed task input (its answer's text, the app's summary and wrap-up), once
 *    its batch was applied longer ago than the window (clearConsumedText).
 * 2. The ticket and usage scan offsets of a session no pass reads any more (gone, or dismissed), once the newest of them
 *    was read longer ago than the window (pruneScans on ticket_scans and usage_scans), each scan's judged on its own; the
 *    token usage read from a record goes with its usage scan, so a session read again from the start never counts twice. A
 *    session that exists and is not dismissed keeps its offsets however long idle: without them it would be read again
 *    from the start on the next pass, every launch.
 * 3. Saved attachment files older than the window that nothing names (sweepAttachments). Never one saved before Orbit
 *    began noting what it sends into live sessions: a reply sent into one before then is named nowhere Orbit can read,
 *    so such a file is kept whatever its age.
 *
 * Dismissed outside sessions are deliberately not a rule: a dismissed row is the only thing that keeps its session off
 * the board, so one deleted would come back as new the next time its record is written.
 */
export async function runRetention(
  db: DatabaseSync,
  opts: { now?: () => number; log?: (message: string) => void; stopped?: () => boolean; delayMs?: number } = {},
): Promise<void> {
  const { now = Date.now, log = console.log, stopped = () => false, delayMs = RETENTION_DELAY_MS } = opts
  // Nothing runs in the caller's turn: the launch step that starts the pass never waits on it. Not ref'd, so it holds
  // nothing open.
  await sleep(delayMs, undefined, { ref: false })
  if (stopped()) return
  const cutoff = now() - RETENTION_MS
  // Each half fails on its own: logged, never thrown, and never undoing or holding up the other. Counts only are
  // logged: no text, no file name.
  try {
    const { taskInputTexts, ticketScans, usageScans } = pruneDatabase(db, cutoff)
    if (taskInputTexts + ticketScans + usageScans > 0) {
      log(
        `[orbit] retention: cleared ${taskInputTexts} consumed task input texts, removed ${ticketScans} ticket scan rows and ${usageScans} usage scan rows`,
      )
    }
  } catch (err) {
    log(`[orbit] retention: the database rules failed: ${why(err)}`)
  }
  try {
    const { removed, failed } = await sweepAttachments(db, cutoff, { stopped, now })
    if (removed + failed > 0) {
      log(`[orbit] retention: removed ${removed} unreferenced attachment files${failed > 0 ? `, ${failed} could not be checked or removed` : ''}`)
    }
  } catch (err) {
    log(`[orbit] retention: the attachment sweep failed: ${why(err)}`)
  }
}

/** Why a step failed. A filesystem error gives its code alone: its message carries the path. */
function why(err: unknown): string {
  const fsError = err as NodeJS.ErrnoException | null
  return typeof fsError?.code === 'string' && fsError.path !== undefined ? fsError.code : errorMessage(err)
}

/**
 * The database rules (1 and 2 above) in one transaction; returns how many rows each changed. `cutoff` is the window's
 * edge (epoch ms). A second call changes nothing.
 */
export function pruneDatabase(db: DatabaseSync, cutoff: number): { taskInputTexts: number; ticketScans: number; usageScans: number } {
  return transaction(db, () => ({
    taskInputTexts: clearConsumedText(db, cutoff),
    ticketScans: pruneScans(db, 'ticket_scans', cutoff),
    usageScans: pruneScans(db, 'usage_scans', cutoff),
  }))
}

/**
 * Removes the saved attachments (regular files named as saveAttachments names them, nothing else in the folder) last
 * modified before `cutoff` that nothing names; returns how many went, and how many could not be checked or removed (each
 * left where it is). One file at a time: a local folder, read in the background.
 *
 * Two things can name a file. A stored message event, as an attachment or by a path in its text (a file line, a reply
 * imported from a session's record): the events themselves are read before anything is removed, whichever build of
 * Orbit stored them, to the last one, a slice at a time. And a reply sent into a live session, which no event records:
 * its files are noted in attachment_refs as it goes (deliverLive). The files the events were found to name are noted
 * there too, so the events are read only on a launch that has an old file not yet known to be named. Stopped before
 * the last event was read, nothing is removed.
 *
 * A file saved before the notes began is never removed (getOrSetAttachmentRefsSince): a reply sent into a live session
 * before then is named nowhere Orbit can read. The same holds for one sent later by a build of Orbit without the note:
 * its file can go once it is past the window.
 *
 * What only memory holds (a held reply, a message being sent, a session's read grants) was saved this launch, so it is
 * never old enough.
 */
export async function sweepAttachments(
  db: DatabaseSync,
  cutoff: number,
  opts: { stopped?: () => boolean; now?: () => number; eventsPerSlice?: number } = {},
): Promise<{ removed: number; failed: number }> {
  const { stopped = () => false, now = Date.now, eventsPerSlice = EVENTS_PER_SLICE } = opts
  const result = { removed: 0, failed: 0 }
  const since = getOrSetAttachmentRefsSince(db, now())
  const dir = attachmentsDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    // No message has carried a file yet.
    if (isMissing(err)) return result
    throw err
  }
  const old: { id: string; path: string }[] = []
  for (const name of names) {
    if (stopped()) return result
    const id = savedId(name)
    if (!id) continue
    const path = join(dir, name)
    try {
      // lstat: a link is never followed, and never removed.
      const info = await lstat(path)
      if (info.isFile() && info.mtimeMs >= since && info.mtimeMs < cutoff) old.push({ id, path })
    } catch (err) {
      // One file that cannot be read is left, and the rest are still swept.
      if (!isMissing(err)) result.failed++
    }
  }
  const known = attachmentRefsAmong(db, old.map((f) => f.id))
  const unknown = old.filter((f) => !known.has(f.id))
  // With none left to ask about, no event is read.
  const named = await namedByEvents(db, new Set(unknown.map((f) => f.id)), eventsPerSlice, stopped)
  if (!named) return result
  noteAttachmentRefs(db, [...named])
  for (const { id, path } of unknown) {
    if (stopped()) break
    if (named.has(id)) continue
    try {
      await rm(path)
      result.removed++
    } catch (err) {
      if (!isMissing(err)) result.failed++
    }
  }
  return result
}

/**
 * Which of the saved attachments `wanted` (by id) a stored message event names. The events are read from the first to
 * the last, those stored meanwhile included, a slice at a time with a turn of the event loop between slices; it ends
 * once every wanted file is found named, so at once when none is wanted. Null when `stopped` between slices: what was
 * not read may name any of them.
 */
async function namedByEvents(db: DatabaseSync, wanted: ReadonlySet<string>, eventsPerSlice: number, stopped: () => boolean): Promise<Set<string> | null> {
  const named = new Set<string>()
  let read = 0
  while (named.size < wanted.size) {
    const slice = messagesNaming(db, SAVED_PATH_FRAGMENT, read, eventsPerSlice)
    if (!slice) break
    for (const payload of slice.payloads) for (const id of savedIdsIn(payload)) if (wanted.has(id)) named.add(id)
    read = slice.through
    await yieldToEventLoop()
    if (stopped()) return null
  }
  return named
}
