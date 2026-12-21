import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { pluginKey, type PluginReleaseInfo } from '../../shared/plugins/install'
import type { PluginSource } from '../../shared/plugins/manifest'
import { digestOf, MAX_ARCHIVE_BYTES } from '../plugins/github'

export type VerifiedBundle = PluginReleaseInfo & { tag: string; digest: string }
export type PluginApproval =
  | { kind: 'local'; seal: string }
  | { kind: 'signed' }
  | { kind: 'revoked' }
  | { kind: 'required'; reason: 'grants-changed' }
export type PluginInstallation = {
  active: VerifiedBundle
  previous: VerifiedBundle | null
  approval?: PluginApproval
  enabled: boolean
  /** Disabled updates stay dormant until enabled and retain the last working rollback. */
  working: boolean
}

const DIGEST = /^[a-f0-9]{64}$/
const OWNED_FILE = /^(?:[a-f0-9]{64}\.zip|stage-[a-f0-9-]{36})$/

// A disable and re-enable of the same archive still invalidates its outstanding reviews.
const changes = new WeakMap<DatabaseSync, Map<string, number>>()
export const installationRevision = (db: DatabaseSync, id: string) => changes.get(db)?.get(id) ?? 0

export function pluginApprovalRevision(db: DatabaseSync, bundle: VerifiedBundle): string {
  return bundle.digest + ':' + installationRevision(db, pluginKey(bundle.source))
}

function invalidate(db: DatabaseSync, id: string) {
  const revisions = changes.get(db) ?? new Map<string, number>()
  revisions.set(id, installationRevision(db, id) + 1)
  changes.set(db, revisions)
}

export class PluginStore {
  constructor(readonly db: DatabaseSync, private readonly directory: string) {
    // Preserve installations from development builds that used the manifest ID alone as the primary key.
    const prior = db.prepare("SELECT plugin_id, state FROM plugin_installations WHERE instr(plugin_id, ':') = 0").all()
    if (!prior.length) return
    this.transaction(() => {
      for (const row of prior) {
        const installation = JSON.parse(String(row.state)) as PluginInstallation
        const key = pluginKey(installation.active.source)
        db.prepare('INSERT INTO plugin_installations(plugin_id,state) VALUES(?,?)').run(key, row.state!)
        for (const table of ['plugin_records', 'plugin_launches']) {
          db.prepare('UPDATE ' + table + ' SET plugin_id=? WHERE plugin_id=?').run(key, row.plugin_id!)
        }
        db.prepare('DELETE FROM plugin_installations WHERE plugin_id=?').run(row.plugin_id!)
      }
    })
  }

  private directoryExists(create = false): boolean {
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(this.directory, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error('Invalid private plugin directory')
    return !!stat
  }

  private archive(digest: string): string {
    if (digest.length !== 64 || !DIGEST.test(digest)) throw new Error('Invalid plugin archive digest')
    return join(this.directory, `${digest}.zip`)
  }

  read(bundle: VerifiedBundle): Buffer {
    if (!this.directoryExists()) throw new Error('Plugin archive is missing')
    const file = openSync(this.archive(bundle.digest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(file)
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_ARCHIVE_BYTES) throw new Error('Invalid stored plugin archive')
      const bytes = Buffer.allocUnsafe(stat.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const read = readSync(file, bytes, offset, bytes.length - offset, null)
        if (!read) break
        offset += read
      }
      const stored = bytes.subarray(0, offset)
      if (stored.length !== stat.size || digestOf(stored) !== bundle.digest) throw new Error('Stored plugin archive failed SHA-256 verification')
      return stored
    } finally {
      closeSync(file)
    }
  }

  /** Publish bytes before the SQLite pointer can reference them. Interrupted writes leave only reclaimable files. */
  stage(digest: string, bytes: Buffer): void {
    if (bytes.length > MAX_ARCHIVE_BYTES || digestOf(bytes) !== digest) throw new Error('Cannot stage unverified plugin bytes')
    const final = this.archive(digest)
    this.directoryExists(true)
    const staging = join(this.directory, `stage-${randomUUID()}`)
    try {
      const file = openSync(staging, 'wx', 0o600)
      try {
        writeFileSync(file, bytes)
        fsyncSync(file)
      } finally {
        closeSync(file)
      }
      renameSync(staging, final)
      const directory = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        fsyncSync(directory)
      } finally {
        closeSync(directory)
      }
    } finally {
      rmSync(staging, { force: true })
    }
  }

  list(): PluginInstallation[] {
    const rows = this.db.prepare('SELECT state FROM plugin_installations ORDER BY plugin_id').all() as { state: string }[]
    return rows.map(({ state }) => JSON.parse(state) as PluginInstallation)
  }

  hasSavedConnectorData(source: PluginSource): boolean {
    return this.hasDataForKey(pluginKey(source))
  }

  private hasDataForKey(key: string): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM plugin_records WHERE source=?
      UNION ALL
      SELECT 1 FROM plugin_launches WHERE source=?
      UNION ALL
      SELECT 1 FROM plugin_retained_records WHERE source=?
      UNION ALL
      SELECT 1 FROM plugin_retained_launches WHERE source=?
      LIMIT 1
    `).get(key, key, key, key)
  }

  private transaction(write: () => void) {
    this.db.exec('SAVEPOINT plugin_change')
    try {
      write()
      this.db.exec('RELEASE plugin_change')
    } catch (error) {
      this.db.exec('ROLLBACK TO plugin_change; RELEASE plugin_change')
      throw error
    }
  }

  save(installation: PluginInstallation): void {
    const { source, manifest } = installation.active
    this.transaction(() => {
      this.db.prepare('INSERT INTO plugin_installations(plugin_id, state) VALUES (?, ?) ON CONFLICT(plugin_id) DO UPDATE SET state=excluded.state').run(
        pluginKey(source), JSON.stringify(installation),
      )
      if (!manifest.grants) return
      for (const table of ['records', 'launches']) {
        this.db.prepare('UPDATE plugin_retained_' + table + ' SET plugin_id=source WHERE source=? AND plugin_id<>source')
          .run(pluginKey(source))
        this.db.prepare(`INSERT INTO plugin_${table} SELECT * FROM plugin_retained_${table} WHERE source=?`).run(pluginKey(source))
        this.db.prepare(`DELETE FROM plugin_retained_${table} WHERE source=?`).run(pluginKey(source))
      }
    })
    invalidate(this.db, pluginKey(source))
  }

  remove(id: string, retain = false): void {
    this.transaction(() => {
      if (!retain && this.hasDataForKey(id)) {
        this.db.prepare('INSERT OR IGNORE INTO plugin_erased(source) VALUES(?)').run(id)
      }
      for (const table of ['records', 'launches']) {
        if (retain) {
          this.db.prepare(`INSERT INTO plugin_retained_${table} SELECT * FROM plugin_${table} WHERE source=?`).run(id)
        } else {
          this.db.prepare(`DELETE FROM plugin_retained_${table} WHERE source=?`).run(id)
        }
      }
      // Active records and launches cascade from the installation. Conversations belong to Orbit.
      this.db.prepare('DELETE FROM plugin_installations WHERE plugin_id = ?').run(id)
    })
    invalidate(this.db, id)
  }

  collect(): void {
    if (!this.directoryExists()) return
    const retained = new Set(this.list().flatMap(({ active, previous }) => [
      `${active.digest}.zip`, ...(previous ? [`${previous.digest}.zip`] : []),
    ]))
    for (const file of readdirSync(this.directory)) {
      if (OWNED_FILE.test(file) && !retained.has(file)) rmSync(join(this.directory, file), { force: true })
    }
  }
}
