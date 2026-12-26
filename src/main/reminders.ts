import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { sessionLink } from '../shared/orbitLinks'
import { runDisplayTitle } from '../shared/runs'
import { localMinute, uniqueInstant } from '../shared/schedule'
import type { Run } from '../shared/types'
import { NOTICE_BODY_CHARS, noticeText, type SessionNotice, type ShowNotice } from './notices'
import { stmt, transaction } from './store/db'
import { keepNotice } from './store/sessionNotices'
import { reminderTasks } from './store/todos'

interface Pending {
  id: string
  link: string
  session: string
  task_id: string | null
  message: string
  due_at: number
  time_zone: string
}

function details(row: Pending) {
  return {
    id: row.id, message: row.message, taskId: row.task_id,
    local: localMinute(row.due_at, row.time_zone), timeZone: row.time_zone, instant: new Date(row.due_at).toISOString(),
  }
}

/** A single indexed alarm, also checked after sleep and on launch. Never waits for macOS permission to deliver the next. */
export class Reminders {
  private timer?: NodeJS.Timeout

  constructor(private db: DatabaseSync, private changed: () => void, private show?: ShowNotice, private pendingChanged?: (ids: string[]) => void) {}

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private arm(): void {
    this.stop()
    const next = stmt(this.db, 'SELECT due_at FROM reminders ORDER BY due_at LIMIT 1').get()
    if (next) this.timer = setTimeout(this.wake, Math.min(2_147_483_647, Number(next.due_at) - Date.now()))
  }

  wake = (): void => {
    try {
      const at = Date.now()
      const notices = transaction(this.db, () => {
        const due = stmt(this.db, 'DELETE FROM reminders WHERE due_at <= ? RETURNING *').all(at) as unknown as Pending[]
        return due.sort((a, b) => a.due_at - b.due_at).map(row => {
          const notice: SessionNotice = { title: 'Reminder', body: row.message, session: row.session, link: row.link }
          keepNotice(this.db, { ...notice, at })
          return { notice, id: row.id }
        })
      })
      this.arm()
      // The bell and dequeue are durable before the single best-effort desktop attempt.
      if (notices.length) {
        this.changed()
        this.pendingChanged?.(notices.map(n => n.id))
      }
      for (const { notice } of notices) {
        this.show?.(notice).catch(error => console.warn('[orbit] Reminder saved in bell, desktop failed:', errorMessage(error)))
      }
    } catch (error) {
      console.error('[orbit] Reminder check failed:', errorMessage(error))
      this.stop()
      this.timer = setTimeout(this.wake, 60_000)
    }
  }

  call(run: Run & { nativeRef: string }, args: Record<string, unknown>): string {
    const { action, id, taskId, message, date } = args
    const link = sessionLink(run.provider, run.nativeRef)
    const tasks = () => reminderTasks(this.db, run.provider, run.nativeRef)
    const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (action === 'list') {
      const pending = stmt(this.db, 'SELECT * FROM reminders WHERE link = ? ORDER BY due_at').all(link) as unknown as Pending[]
      return JSON.stringify({ link, now: localMinute(Date.now(), systemZone), timeZone: systemZone, pending: pending.map(details), tasks: tasks() })
    }
    if (action !== 'set' && action !== 'reschedule' && action !== 'cancel') throw new Error('Choose set, list, reschedule or cancel')
    let prior: Pending | undefined
    let body: string
    let task: string | null
    if (action !== 'set') {
      if (typeof id !== 'string') throw new Error('Use the reminder id from list')
      prior = stmt(this.db, 'SELECT * FROM reminders WHERE link = ? AND id = ?').get(link, id) as unknown as Pending | undefined
      if (!prior) throw new Error('No such pending reminder in this session. Check list')
      if (action === 'cancel') {
        stmt(this.db, 'DELETE FROM reminders WHERE id = ?').run(id)
        this.arm()
        this.pendingChanged?.([id])
        return JSON.stringify({ status: 'cancelled', ...details(prior) })
      }
      if (message != null || taskId != null) throw new Error('Reschedule only changes the time')
      body = prior.message
      task = prior.task_id
    } else {
      if (id != null) throw new Error('Use reschedule to change an existing reminder')
      body = noticeText(message, 'message', NOTICE_BODY_CHARS)
      if (!body) throw new Error('A reminder needs a message')
      if (taskId != null && (typeof taskId !== 'string' || !tasks().some(task => task.id === taskId)))
        throw new Error('Choose an open task from this session’s list')
      task = taskId ?? null
    }

    const zone = args.timeZone === undefined ? prior?.time_zone ?? systemZone : args.timeZone
    if (typeof zone !== 'string') throw new Error('Use a valid time zone')
    const { time = prior ? localMinute(prior.due_at, prior.time_zone).slice(11) : '09:00' } = args
    const due = uniqueInstant(date, time, zone)
    if (due <= Date.now()) throw new Error('Choose a future time')
    const same = stmt(this.db, `SELECT * FROM reminders WHERE link = ? AND due_at = ? AND message = ? AND coalesce(task_id, '') = ?`)
      .get(link, due, body, task ?? '') as unknown as Pending | undefined
    if (same && prior && same.id !== prior.id) throw new Error('Another reminder already exists at that time. Check list')
    if (same && !prior) return JSON.stringify({ status: 'scheduled', ...details(same), link })

    const key = prior?.id ?? randomUUID()
    const saved = prior
      ? stmt(this.db, 'UPDATE reminders SET due_at = ?, time_zone = ? WHERE id = ? RETURNING *').get(due, zone, key)
      : stmt(this.db, 'INSERT INTO reminders (id, link, session, task_id, message, due_at, time_zone) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *')
        .get(key, link, runDisplayTitle(run), task, body, due, zone)
    this.arm()
    this.pendingChanged?.([key])
    return JSON.stringify({ status: 'scheduled', ...details(saved as unknown as Pending), link })
  }
}
