import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../shared/guards'
import type { Scope } from '../../shared/plugins/projects'
import { publicRef } from './cards'

type Entry = {
  primary: string | null; directProjectId: string | null; source: string
  order: number; revision: number; related: string[]
}
export type Records = { book: { entries: Record<string, Entry> }; preferences?: unknown; anchor?: unknown }
const sources = new Set(['manual', 'title', 'branch', 'worktree', 'launch', 'message'])

export function projectRecords(db: DatabaseSync, source: string, scope: Scope) {
  const key = [source, scope.workspaceId, scope.userId]
  const current = () => {
    const row = db.prepare('SELECT revision,payload FROM plugin_records WHERE source=? AND workspace=? AND account=?')
      .get(...key) as { revision: number; payload: string } | undefined
    const data: Records = row ? JSON.parse(row.payload) : { book: { entries: {} } }
    return { ...data, revision: row?.revision ?? 0 }
  }
  const blocked = () => {
    const rows = db.prepare('SELECT payload FROM plugin_records WHERE source=? AND (workspace<>? OR account<>?)').all(...key)
    return new Set(rows.flatMap(row => Object.keys((JSON.parse(String(row.payload)) as Records).book.entries)))
  }
  function save(input: unknown, roots: Set<string>, origins: ReadonlyMap<string, Pick<Entry, 'primary' | 'directProjectId' | 'order'>>) {
    const prior = current()
    if (!isRecord(input) || input.revision !== prior.revision || !isRecord(input.book) || !isRecord(input.book.entries)) {
      throw new Error('conflict')
    }
    const entries = input.book.entries
    const forbidden = blocked()
    for (const [ref, value] of Object.entries(entries)) {
      const before = prior.book.entries[ref]
      const origin = origins.get(ref)
      if (before && JSON.stringify(before) === JSON.stringify(value)) continue
      if (!roots.has(ref) || forbidden.has(ref) || !isRecord(value) ||
        !(value.primary === null || isUuid(value.primary)) || !(value.directProjectId === null || isUuid(value.directProjectId)) ||
        (value.primary && value.directProjectId) || !Array.isArray(value.related) || !value.related.every(isUuid) ||
        typeof value.source !== 'string' || !sources.has(value.source) || (value.source === 'launch' &&
          (!origin || origin.primary !== value.primary || origin.directProjectId !== value.directProjectId ||
           origin.order !== value.order || value.related.length !== 0)) ||
        typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision <= (before?.revision ?? -1) ||
        (before?.source === 'manual' && value.source !== 'manual') || !Number.isFinite(value.order)) throw new Error('conflict')
    }
    if (Object.keys(prior.book.entries).some(ref => !Object.hasOwn(entries, ref))) throw new Error('conflict')
    const payload = JSON.stringify({ book: { entries }, preferences: input.preferences, anchor: input.anchor })
    if (Buffer.byteLength(payload) > 4_194_304) throw new Error('Record limit exceeded')
    db.prepare(`INSERT INTO plugin_records(plugin_id,source,workspace,account,revision,payload) VALUES(?,?,?,?,?,?)
      ON CONFLICT(source,workspace,account) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`)
      .run(source, ...key, prior.revision + 1, payload)
    return prior.revision + 1
  }
  return { current, save, blocked }
}

// Called in the same transaction as the native merge, even while a plugin is disabled.
export function rekeyRecords(db: DatabaseSync, from: string, to: string) {
  if (from === to) return
  for (const table of ['plugin_records', 'plugin_retained_records']) {
    // Only bring a saved book into JS if it could contain the old card reference.
    const candidates = db.prepare(`SELECT rowid,payload FROM ${table} WHERE source=? AND instr(payload, ?)>0`)
    for (const { source } of db.prepare(`SELECT DISTINCT source FROM ${table}`).all()) {
      const previous = publicRef(String(source), from)
      const next = publicRef(String(source), to)
      for (const row of candidates.all(String(source), previous)) {
        const data: Records = JSON.parse(String(row.payload))
        const { entries } = data.book
        const old = entries[previous]
        const existing = entries[next]
        if (!old && !(isRecord(data.anchor) && data.anchor.ref === previous)) continue
        if (old && (!existing || (old.source === 'manual' && existing.source !== 'manual'))) entries[next] = old
        delete entries[previous]
        if (isRecord(data.anchor) && data.anchor.ref === previous) data.anchor.ref = next
        db.prepare(`UPDATE ${table} SET revision=revision+1,payload=? WHERE rowid=?`).run(JSON.stringify(data), row.rowid!)
      }
    }
  }
}
