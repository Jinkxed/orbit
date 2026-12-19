import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { PluginReleaseInfo } from '../../shared/plugins/install'
import { digestOf, MAX_ARCHIVE_BYTES } from '../plugins/github'

export type VerifiedBundle = PluginReleaseInfo & { tag: string; digest: string }
export type PluginInstallation = {
  active: VerifiedBundle
  previous: VerifiedBundle | null
  enabled: boolean
  /** Disabled updates stay dormant until enabled and retain the last working rollback. */
  working: boolean
}

const DIGEST = /^[a-f0-9]{64}$/
const OWNED_FILE = /^(?:[a-f0-9]{64}\.zip|stage-[a-f0-9-]{36})$/

export class PluginStore {
  constructor(private readonly db: DatabaseSync, private readonly directory: string) {}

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

  save(installation: PluginInstallation): void {
    this.db.prepare('INSERT OR REPLACE INTO plugin_installations(plugin_id, state) VALUES (?, ?)').run(
      installation.active.source.pluginId, JSON.stringify(installation),
    )
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM plugin_installations WHERE plugin_id = ?').run(id)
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
