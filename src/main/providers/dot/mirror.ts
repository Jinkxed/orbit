/**
 * The dot's room on disk: `<dataRoot>/dot/<roomId>.jsonl`, one line per version of a message, appended only. Reading it
 * back keeps each message's newest version (its `updatedAt`, a later line winning a tie), drops deleted ones, and sorts
 * them by `createdAt`, then id. A line `{"roomStart": <id>}` records that the room's first message is mirrored, so a
 * later backfill can stop once it meets messages it already has. A line `{"members": {"dot": <id>, "owner": <id>}}`
 * records which room member is the dot (and which the owner), so the thread is read right with the dot offline. A line
 * `{"task": <DotTask>}` records what was last read of a task the dot delegated (its title and status), so the thread names
 * it and a finished task is never asked about again. The file holds Chad's own messages: it is his alone (0600, in a
 * 0700 folder).
 */
import { appendFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from '../../../shared/guards'
import { ensurePrivateDir } from '../../fsAtomic'
import { isMissing } from '../../fsErrors'
import { parseJsonObject } from '../../jsonl'
import { readLinesFrom } from '../../outside/thread/tail'
import { DOT_TASK_STATUSES, type DotMessage, type DotRoom, type DotTask, PLAIN_ID } from './types'

/** The folder of mirrors under the data root. */
export const dotMirrorFolder = (dataRoot: string): string => join(dataRoot, 'dot')

/** When a version of a message was made: its update, else its creation. */
const versionTime = (m: DotMessage): number => Date.parse(m.updatedAt ?? m.createdAt)

/** Which room member is the dot, and which the owner when the room names one, as the mirror records them. */
export interface DotMembers {
  dot: string
  owner?: string
}

/** A `{"members": ...}` line's members, or null when `v` is not one. */
function membersLine(v: Record<string, unknown>): DotMembers | null {
  const m = isRecord(v['members']) ? v['members'] : null
  if (!m || typeof m['dot'] !== 'string' || !m['dot']) return null
  return { dot: m['dot'], ...(typeof m['owner'] === 'string' && m['owner'] ? { owner: m['owner'] } : {}) }
}

/**
 * Whether version `next` of a message replaces `known`, the one kept so far: it is newer by its time, or as new and
 * read later (a later line, a later page).
 */
const replaces = (next: DotMessage, known: DotMessage | undefined): boolean => !known || versionTime(next) >= versionTime(known)

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Messages in room order: created first, then by id. */
export const byRoomOrder = (a: DotMessage, b: DotMessage): number => Date.parse(a.createdAt) - Date.parse(b.createdAt) || compareIds(a.id, b.id)

/** The messages not deleted, in room order (each creation time parsed once). */
export function inRoomOrder(messages: Iterable<DotMessage>): DotMessage[] {
  return [...messages]
    .filter((m) => !m.deleted)
    .map((m) => ({ m, at: Date.parse(m.createdAt) }))
    .sort((a, b) => a.at - b.at || compareIds(a.m.id, b.m.id))
    .map(({ m }) => m)
}

/** A `{"task": ...}` line's task, or null when `v` is not one. */
function taskLine(v: Record<string, unknown>): DotTask | null {
  const t = isRecord(v['task']) ? v['task'] : null
  if (!t || typeof t['id'] !== 'string' || !t['id'] || typeof t['updatedAt'] !== 'string') return null
  const status = DOT_TASK_STATUSES.find((s) => s === t['status'])
  if (!status) return null
  return { id: t['id'], ...(typeof t['title'] === 'string' && t['title'] ? { title: t['title'] } : {}), status, updatedAt: t['updatedAt'] }
}

/** Whether two reads of a task say the same: its title, status and update time. */
export const sameTask = (a: DotTask | undefined, b: DotTask): boolean => a !== undefined && a.title === b.title && a.status === b.status && a.updatedAt === b.updatedAt

const isMessage = (v: Record<string, unknown>): v is Record<string, unknown> & DotMessage =>
  typeof v['id'] === 'string' && typeof v['createdAt'] === 'string' && typeof v['authorId'] === 'string' && Array.isArray(v['attachments'])

/** What a mirror's lines say. */
export interface MirrorState {
  /** The newest version of every message, by id, deleted ones included. */
  latest: Map<string, DotMessage>
  /** The room's first message, once a backfill reached it. */
  start: string | null
  members: DotMembers | null
  /** What was last recorded of each delegated task, by id. */
  tasks: Map<string, DotTask>
}

export const emptyMirror = (): MirrorState => ({ latest: new Map(), start: null, members: null, tasks: new Map() })

/**
 * Pure: what the mirror's lines say, read in order into `state` (a new one, or an earlier read continued with the lines
 * that followed). A line that is not JSON (cut short by a crash mid-write) is skipped: the sync reads that message again.
 */
export function parseMirror(lines: Iterable<{ text: string }>, state: MirrorState = emptyMirror()): MirrorState {
  for (const line of lines) {
    const value = parseJsonObject<Record<string, unknown>>(line.text)
    if (!value) continue
    if (typeof value['roomStart'] === 'string') {
      state.start = value['roomStart']
      continue
    }
    const members = membersLine(value)
    if (members) {
      state.members = members
      continue
    }
    const task = taskLine(value)
    if (task) {
      state.tasks.set(task.id, task)
      continue
    }
    if (isMessage(value) && replaces(value, state.latest.get(value.id))) state.latest.set(value.id, value)
  }
  return state
}

/**
 * Read only: the mirror at `path` from byte `from` (a line start) on, read into `state` (parseMirror), with where the
 * next read starts (after its last whole line) and the file's size. Null when it is not there.
 */
export async function readMirror(path: string, state?: MirrorState, from = 0): Promise<{ state: MirrorState; next: number; size: number } | null> {
  const read = await readLinesFrom(path, from)
  return read && { state: parseMirror(read.lines, state), next: read.next, size: read.size }
}

export class DotMirror {
  readonly path: string
  private loading: Promise<MirrorState> | null = null
  /** The messages in room order, kept until the next append changes them. */
  private sorted: DotMessage[] | null = null
  /** The room's newest message (null: none); undefined until found again (its newest version was deleted). */
  private newestMessage: DotMessage | null | undefined = undefined
  /** The folder and file were made owner-only, by this mirror's first write. */
  private madePrivate = false
  /** Appends, one at a time, so lines never interleave. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly dataRoot: string,
    readonly roomId: string,
  ) {
    // Used as a file name: a plain id only.
    if (!PLAIN_ID.test(roomId)) throw new Error(`Not a dot room id Orbit can keep: ${JSON.stringify(roomId.slice(0, 40))}`)
    this.path = join(dotMirrorFolder(dataRoot), `${roomId}.jsonl`)
  }

  /** The room's messages, deleted ones left out, in room order. Kept between appends: never changed by the caller. */
  async read(): Promise<readonly DotMessage[]> {
    const { latest } = await this.load()
    return (this.sorted ??= inRoomOrder(latest.values()))
  }

  /** The room's newest message (deleted ones left out); null when none is mirrored. */
  async newest(): Promise<DotMessage | null> {
    await this.load()
    if (this.newestMessage === undefined) this.newestMessage = (await this.read()).at(-1) ?? null
    return this.newestMessage
  }

  /** Whether a message (deleted or not) is in the mirror. */
  async has(id: string): Promise<boolean> {
    return (await this.load()).latest.has(id)
  }

  /** The id of the room's first message, once a backfill reached it. */
  async roomStart(): Promise<string | null> {
    return (await this.load()).start
  }

  /**
   * Appends each message that is new, or a newer or different version of one the mirror has; answers those it wrote.
   * Older versions than the mirror's are skipped.
   */
  append(messages: DotMessage[]): Promise<DotMessage[]> {
    return this.enqueue(async () => {
      const { latest } = await this.load()
      // What this append writes, by id: kept once the write worked, and what a later copy in the same batch is judged by.
      const batch = new Map<string, DotMessage>()
      const written: DotMessage[] = []
      for (const message of messages) {
        const known = batch.get(message.id) ?? latest.get(message.id)
        if (known && (versionTime(message) < versionTime(known) || isDeepStrictEqual(message, known))) continue
        batch.set(message.id, message)
        written.push(message)
      }
      if (!written.length) return written
      await this.write(written.map((m) => `${JSON.stringify(m)}\n`).join(''))
      for (const message of written) {
        latest.set(message.id, message)
        this.keepNewest(message)
      }
      this.sorted = null
      return written
    })
  }

  /** Which member is the dot (and the owner), once recorded. */
  async members(): Promise<DotMembers | null> {
    return (await this.load()).members
  }

  /** Records which member of `room` is the dot and which the owner; nothing when the mirror says so already. */
  markMembers(room: Pick<DotRoom, 'dotMemberId' | 'ownerMemberId'>): Promise<void> {
    const members: DotMembers = { dot: room.dotMemberId, ...(room.ownerMemberId ? { owner: room.ownerMemberId } : {}) }
    return this.enqueue(async () => {
      const state = await this.load()
      if (state.members?.dot === members.dot && state.members.owner === members.owner) return
      await this.write(`${JSON.stringify({ members })}\n`)
      state.members = members
    })
  }

  /** What was last recorded of each task the dot delegated, by its id. */
  async tasks(): Promise<ReadonlyMap<string, DotTask>> {
    return (await this.load()).tasks
  }

  /** Records what was read of a delegated task; nothing when the mirror says the same of it already. */
  markTask(task: DotTask): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.load()
      if (sameTask(state.tasks.get(task.id), task)) return
      await this.write(`${JSON.stringify({ task })}\n`)
      state.tasks.set(task.id, task)
    })
  }

  /** Records that `id` is the room's first message. */
  markRoomStart(id: string): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.load()
      if (state.start === id) return
      await this.write(`${JSON.stringify({ roomStart: id })}\n`)
      state.start = id
    })
  }

  /** The newest message after `message` was written: it, when it is as new as the newest; found again when deleted. */
  private keepNewest(message: DotMessage): void {
    const newest = this.newestMessage
    if (newest === undefined) return
    if (message.deleted) {
      if (newest?.id === message.id) this.newestMessage = undefined
    } else if (!newest || byRoomOrder(message, newest) >= 0) {
      this.newestMessage = message
    }
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job)
    this.queue = run.catch(() => {})
    return run
  }

  /** The file read once (readMirror); a failed read is tried again by the next call. */
  private load(): Promise<MirrorState> {
    this.loading ??= this.loadOnce().catch((err: unknown) => {
      this.loading = null
      throw err
    })
    return this.loading
  }

  private async loadOnce(): Promise<MirrorState> {
    const read = await readMirror(this.path)
    // A line cut short has no newline: start the next on a line of its own.
    if (read && read.next < read.size) await this.write('\n')
    return read?.state ?? emptyMirror()
  }

  private async write(text: string): Promise<void> {
    if (!this.madePrivate) {
      ensurePrivateDir(dotMirrorFolder(this.dataRoot))
      // A file made before, or by hand, with wider access is narrowed to its owner before anything more is written.
      try {
        await chmod(this.path, 0o600)
      } catch (err) {
        if (!isMissing(err)) throw err
      }
      this.madePrivate = true
    }
    await appendFile(this.path, text, { encoding: 'utf8', mode: 0o600 })
  }
}
