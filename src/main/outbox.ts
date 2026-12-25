import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { fileNames } from '../shared/attachments'
import type { HeldReply } from '../shared/thread'
import { STOP_UNDER_WAY } from './providers/types'
import { deleteOutbox, insertOutbox, listOutbox, updateOutbox, type OutboxKind, type OutboxMessage } from './store/outbox'

/**
 * A message refused because its run's Stop is under way (STOP_UNDER_WAY), before the run recorded it. Once recorded, a
 * Stop's refusal is StoppedBeforeSendError.
 */
export class StopUnderWayError extends Error {
  constructor() {
    super(STOP_UNDER_WAY)
  }
}

/**
 * One send to a session: its signal aborts when a Stop begins (refusing what has not reached the session yet), and
 * `stopped` says whether a Stop still stands for it (false again once that Stop failed). `done` once the send settled.
 */
export interface SendHandle {
  readonly signal: AbortSignal
  readonly stopped: boolean
  done(): void
}

/**
 * Why an outside session's reply whose send was under way when Orbit stopped is not sent again by itself: it may have
 * reached the session.
 */
export const SEND_CUT_SHORT = 'Orbit closed while this was being sent, so it may have reached the session; Send again to send it anyway'

/**
 * One held message. `waiting` until it goes; `sending` while it goes (a run's thread shows it until the run records
 * it); `failed` when its send failed and it waits for Send again (an outside session's reply).
 */
export interface OutboxEntry {
  message: OutboxMessage
  state: 'waiting' | 'sending' | 'failed'
  /** Why its send failed (state `failed`). */
  error: string | null
  /** Its row; null once the run recorded its message (a quit no longer loses it), or when it was never stored. */
  row: number | null
  /** The send carrying it, while it goes. */
  send: SendHandle | null
}

/** An entry as the thread view shows it. */
export const shownReply = ({ message, error }: OutboxEntry): HeldReply => ({
  text: message.text,
  images: message.images,
  shells: message.shells ?? [],
  // Its `/name` words, so a reply joined on keeps them (holdReply).
  ...(message.mentions?.length ? { mentions: message.mentions } : {}),
  error,
})

/** Why a held message was not sent because its session's provider is hidden or no longer installed. */
export const HELD_PROVIDER_HIDDEN = 'Its agent is hidden or not installed; show it in Settings, then Send again'

/**
 * Why a held message cannot go at all, found before it is sent (after a restart, say): a file it carries is gone, or
 * its provider is hidden or missing (`shown` false). Null when it can go.
 */
export function cannotGo(message: OutboxMessage, shown: boolean): string | null {
  const gone = message.images.filter((i) => !existsSync(i.path))
  if (gone.length > 0) {
    const names = fileNames(gone)
    return names.length > 0 ? `A file it carries is gone: ${names.join(', ')}` : 'An image it carries is gone'
  }
  return shown ? null : HELD_PROVIDER_HIDDEN
}

interface Line {
  entries: OutboxEntry[]
  /** The key's Stop under way: the gate is closed while it is set. */
  stop: Promise<void> | null
  /** Every send in flight to the key, each aborted (and marked stopped) when a Stop begins. */
  sends: Set<{ abort: AbortController; stopped: boolean }>
  /** The sends the Stop under way marked stopped (none an earlier Stop had): what a failed Stop gives back. */
  caught: { stopped: boolean }[]
  /** The key's changes (a run's effort picks) in the order asked, settled either way; null when none is under way. */
  changes: Promise<void> | null
}

/**
 * What Orbit holds for each run (kind 'run') or outside session (kind 'outside') until it may go, in the order typed,
 * with each key's Stop gate, its sends in flight, and its ordered changes. Entries are stored (the outbox table) until
 * the run records them or they are sent or dropped, so a crash or quit keeps them: an Outbox made at launch starts with
 * what the last one left, every entry waiting but one whose send had failed, and an outside session's reply whose send
 * was under way (it may have reached the session: SEND_CUT_SHORT, for Send again). A run's entry is stored only until
 * the run records it, before it is sent, so one left is one never sent. The policy (when an entry goes, what a turn end
 * does) is its owner's: the supervisor for runs, the held replies for outside sessions.
 */
export class Outbox {
  private readonly lines = new Map<string, Line>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly kind: OutboxKind,
    private readonly onSendsIdle?: (key: string) => void,
  ) {
    for (const row of listOutbox(db, kind)) {
      const error = row.error ?? (row.sending && kind === 'outside' ? SEND_CUT_SHORT : null)
      this.line(row.key).entries.push({ message: row.message, state: error ? 'failed' : 'waiting', error, row: row.id, send: null })
    }
  }

  private line(key: string): Line {
    let line = this.lines.get(key)
    if (!line) this.lines.set(key, (line = { entries: [], stop: null, sends: new Set(), caught: [], changes: null }))
    return line
  }

  /** Forgets a key's line once nothing of it is left. */
  private tidy(key: string): void {
    const line = this.lines.get(key)
    if (line && line.entries.length === 0 && !line.stop && line.sends.size === 0 && !line.changes) this.lines.delete(key)
  }

  /** The key's entries, in the order they go. */
  list(key: string): readonly OutboxEntry[] {
    return this.lines.get(key)?.entries ?? []
  }

  /** Every key with an entry. */
  keys(): string[] {
    return [...this.lines].flatMap(([key, line]) => (line.entries.length > 0 ? [key] : []))
  }

  /** Refuses (StopUnderWayError) while the key's Stop is under way: nothing new goes to it. */
  assertOpen(key: string): void {
    if (this.stopping(key)) throw new StopUnderWayError()
  }

  /**
   * Holds a message behind the key's entries. Refused (StopUnderWayError) while the key's Stop is under way. `stored`
   * false for a message its run recorded already (a first message on its way while the run starts).
   */
  push(key: string, message: OutboxMessage, opts: { stored?: boolean } = {}): OutboxEntry {
    this.assertOpen(key)
    const row = opts.stored === false ? null : insertOutbox(this.db, this.kind, key, message)
    const entry: OutboxEntry = { message, state: 'waiting', error: null, row, send: null }
    this.line(key).entries.push(entry)
    return entry
  }

  /** Changes an entry's message or why it failed (`error` null: waiting again), stored with it. */
  update(entry: OutboxEntry, patch: { message?: OutboxMessage; error?: string | null }): void {
    if (patch.message) entry.message = patch.message
    if (patch.error !== undefined) {
      entry.error = patch.error
      entry.state = patch.error === null ? 'waiting' : 'failed'
    }
    this.store(entry)
  }

  private store(entry: OutboxEntry): void {
    if (entry.row !== null) updateOutbox(this.db, entry.row, entry.message, entry.error, entry.state === 'sending')
  }

  /** The run recorded the entry's message: its log has it now, so its row goes (in the caller's transaction). */
  recorded(entry: OutboxEntry): void {
    if (entry.row !== null) deleteOutbox(this.db, entry.row)
    entry.row = null
  }

  /** Takes the entry out of the key's line, and its row. */
  remove(key: string, entry: OutboxEntry): void {
    const line = this.lines.get(key)
    const i = line?.entries.indexOf(entry) ?? -1
    if (i < 0) return
    line!.entries.splice(i, 1)
    this.recorded(entry)
    this.tidy(key)
  }

  /** Forgets every entry of the key (its run is gone), rows included; whether there were any. */
  forget(key: string): boolean {
    const entries = [...this.list(key)]
    for (const entry of entries) this.remove(key, entry)
    return entries.length > 0
  }

  /**
   * A send to the key: its signal aborts once a Stop begins (already aborted while one is under way). `done` once the
   * send settled. With `entry`, the entry is `sending` (stored so, so a launch knows its send was under way) and
   * carries it until then.
   */
  sendSignal(key: string, entry?: OutboxEntry): SendHandle {
    const line = this.line(key)
    const send = { abort: new AbortController(), stopped: false }
    if (line.stop) {
      send.abort.abort()
      send.stopped = true
      line.caught.push(send)
    }
    line.sends.add(send)
    const handle: SendHandle = {
      signal: send.abort.signal,
      get stopped() {
        return send.stopped
      },
      done: () => {
        if (!line.sends.delete(send)) return
        if (entry?.send === handle) entry.send = null
        this.tidy(key)
        if (!line.sends.size) this.onSendsIdle?.(key)
      },
    }
    if (entry) {
      entry.state = 'sending'
      entry.send = handle
      this.store(entry)
    }
    return handle
  }

  /** Whether a send to the key is under way, excluding the caller's own send if given. */
  sending(key: string, except?: AbortSignal): boolean {
    const sends = this.lines.get(key)?.sends
    if (!sends) return false
    for (const send of sends) if (send.abort.signal !== except) return true
    return false
  }

  /** Direct sends, provider Stops and settings changes can run even when no message is queued. */
  get hasPendingOperations(): boolean {
    for (const line of this.lines.values()) if (line.sends.size > 0 || line.stop || line.changes) return true
    return false
  }

  /** The key's Stop under way, if any. */
  stopOf(key: string): Promise<void> | undefined {
    return this.lines.get(key)?.stop ?? undefined
  }

  stopping(key: string): boolean {
    return this.stopOf(key) !== undefined
  }

  /** A Stop begins: the gate closes (pushes refused) and every send in flight to the key is aborted. */
  closeGate(key: string, stop: Promise<void>): void {
    const line = this.line(key)
    line.stop = stop
    line.caught = [...line.sends].filter((send) => !send.stopped)
    for (const send of line.sends) send.abort.abort()
    for (const send of line.caught) send.stopped = true
  }

  /**
   * The Stop `stop` is no longer under way: the gate opens. One that `failed` no longer stands for the sends it caught
   * (their signals stay aborted: what had not reached the session by then was refused, but what had goes on); an
   * earlier Stop that settled still stands for those it caught.
   */
  openGate(key: string, stop: Promise<void>, failed = false): void {
    const line = this.lines.get(key)
    if (line?.stop !== stop) return
    line.stop = null
    if (failed) for (const send of line.caught) send.stopped = false
    line.caught = []
    this.tidy(key)
  }

  /**
   * Runs `change` once the key's changes asked before it settle (at once when none is under way), and resolves or
   * rejects with it. A send waits for them (settled).
   */
  inOrder(key: string, change: () => Promise<void>): Promise<void> {
    const line = this.line(key)
    const done = line.changes ? line.changes.then(change) : change()
    const settled = done.catch(() => {})
    line.changes = settled
    void settled.then(() => {
      if (line.changes !== settled) return
      line.changes = null
      this.tidy(key)
    })
    return done
  }

  /** Once the key's changes asked so far settled, either way. */
  async settled(key: string): Promise<void> {
    await this.lines.get(key)?.changes
  }
}
