import type { DatabaseSync } from 'node:sqlite'
import type { DetectedAgents } from '../../shared/agents'
import { SENDING, sendingsOf, setupDone } from '../../shared/sending'
import type { SettingKey } from '../../shared/settingKeys'
import { afterCommit, stmt, transaction } from './sqlite'
import { keepNotice } from './sessionNotices'

/** Before this time an older Orbit may have pruned recorded waits. */
export const HOURS_WAITS_SINCE = 'hours.waitsSince'

export function getSetting(db: DatabaseSync, key: SettingKey): string | null {
  const row = stmt(db, 'SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined
  return row?.value ?? null
}

/** Per database: what hears a sending notice kept, and the agents the last detection found (onSendingNotice). */
const sendingWatchers = new WeakMap<DatabaseSync, { notice(): void; detected(): DetectedAgents | null }>()

/**
 * Has `notice` hear each sending notice setSetting keeps, once its write commits: the app shows it on the desktop
 * (Notifications.takeUnshownSending). `detected` gives the last detection, which housekeeping and Tasks decide their
 * agent from (SENDING): until one is given, a write reads as if no detection has finished. One per database.
 */
export function onSendingNotice(db: DatabaseSync, notice: () => void, detected: () => DetectedAgents | null = () => null): void {
  sendingWatchers.set(db, { notice, detected })
}

/**
 * Writes a setting. Every write goes through here, so when it moves a sending setting (SENDING) to a company it was not
 * sending session content to, by any path, it keeps that setting's notice in the bell, not yet shown on the desktop,
 * in the same transaction, and tells the listener once that commits. A write that leaves the company as it was, or
 * stops the sending, keeps none; nor does one before setup is finished, for a setting that follows the default agent.
 */
export function setSetting(db: DatabaseSync, key: SettingKey, value: string): void {
  const write = () => stmt(db, 'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  const ids = sendingsOf(key)
  if (ids.length === 0) {
    write()
    return
  }
  const watcher = sendingWatchers.get(db)
  const ctx = { get: (k: SettingKey) => getSetting(db, k), detected: watcher?.detected() ?? null }
  transaction(db, () => {
    const afterSetup = setupDone(ctx.get)
    const before = ids.filter((id) => afterSetup || !SENDING[id].afterSetup).map((id) => [id, SENDING[id].to(ctx)] as const)
    write()
    let kept = false
    for (const [id, was] of before) {
      const to = SENDING[id].to(ctx)
      if (!to || to === was) continue
      keepNotice(db, { ...SENDING[id].notice(to), session: '', link: '', at: Date.now(), sending: id })
      kept = true
    }
    if (kept) afterCommit(db, () => sendingWatchers.get(db)?.notice())
  })
}
