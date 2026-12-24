import type { DatabaseSync } from 'node:sqlite'
import { isRecord } from '../../shared/guards'
import { parseJsonObject } from '../jsonl'
import { hasTable, stmt } from './sqlite'

export const recordTables = ['plugin_records', 'plugin_retained_records'] as const

type Book = { book?: { entries?: unknown }; anchor?: unknown }
type Scope = [source: string, workspace: string, account: string]

// Anchors are plugin data. Only a card digest can match a session.
export function anchorRef(anchor: unknown) {
  return isRecord(anchor) && typeof anchor.ref === 'string' && /^[a-f0-9]{64}$/.test(anchor.ref) ? anchor.ref : null
}

export function updateBookRefs(db: DatabaseSync, scope: Scope, added: string[], removed?: string | null) {
  if (removed) {
    stmt(db, 'DELETE FROM plugin_record_refs WHERE source=? AND workspace=? AND account=? AND ref=?').run(...scope, removed)
  }
  if (!added.length) return
  const add = stmt(db, 'INSERT OR IGNORE INTO plugin_record_refs(source,workspace,account,ref) VALUES(?,?,?,?)')
  for (const ref of added) add.run(...scope, ref)
}

// A write from an older build leaves its source marked for repair on next open.
// Current writes clear the mark in the same transaction as the book and its index.
export function markRefsCurrent(db: DatabaseSync, source: string) {
  stmt(db, 'DELETE FROM plugin_refs_pending WHERE source=?').run(source)
}

/** Books move between active and retained storage under the same source and account. */
export function indexPluginReferences(db: DatabaseSync) {
  if (!hasTable(db, 'plugin_record_refs')) {
    db.exec(`CREATE TABLE plugin_record_refs (
      source TEXT NOT NULL, workspace TEXT NOT NULL, account TEXT NOT NULL, ref TEXT NOT NULL,
      PRIMARY KEY (source,ref,workspace,account)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS plugin_refs_pending (source TEXT PRIMARY KEY) WITHOUT ROWID`)
    for (const table of recordTables) {
      db.exec(`INSERT OR IGNORE INTO plugin_refs_pending SELECT DISTINCT source FROM ${table}`)
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        const row = event === 'DELETE' ? 'old' : 'new'
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_refs_${event} AFTER ${event} ON ${table} BEGIN
          INSERT INTO plugin_refs_pending VALUES(${row}.source) ON CONFLICT DO NOTHING;
        END`)
      }
    }
  }
  for (const { source } of db.prepare('SELECT source FROM plugin_refs_pending').all()) {
    db.prepare('DELETE FROM plugin_record_refs WHERE source=?').run(source!)
    for (const table of recordTables) {
      const rows = db.prepare(`SELECT workspace,account,payload FROM ${table} WHERE source=?`)
      for (const { workspace, account, payload } of rows.iterate(source!)) {
        const data = parseJsonObject<Book>(payload)
        const entries = data?.book?.entries
        const refs = isRecord(entries) ? Object.keys(entries) : []
        const anchor = anchorRef(data?.anchor)
        if (anchor) refs.push(anchor)
        updateBookRefs(db, [String(source), String(workspace), String(account)], refs)
      }
    }
    markRefsCurrent(db, String(source))
  }
}
