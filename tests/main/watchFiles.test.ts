// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchFiles, type WatchFolder } from '../../src/main/watchFiles'
import { waitUntil } from '../processes'

describe('watchFiles', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-watch-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** A watch the test drives: each folder's callback, and whether it was closed. */
  function fakeWatch(missing: string[] = []) {
    const folders = new Map<string, { onEvent: (name: string | null) => void; closed: boolean }>()
    const watch: WatchFolder = (folder, onEvent) => {
      if (missing.includes(folder)) throw Object.assign(new Error(`ENOENT: ${folder}`), { code: 'ENOENT' })
      const entry = { onEvent, closed: false }
      folders.set(folder, entry)
      return { close: () => void (entry.closed = true), on: () => undefined as never }
    }
    return { folders, watch }
  }

  it('tells each write to a named file (or an unnamed one), none to the folder\'s other files, and nothing once stopped', () => {
    const { folders, watch } = fakeWatch(['/nowhere/codex'])
    const onChange = vi.fn()
    const stop = watchFiles(['/home/.codex/sqlite/codex.db', '/home/.codex/sqlite/codex.db-wal', '/nowhere/codex/x.db'], onChange, watch)
    expect([...folders.keys()]).toEqual(['/home/.codex/sqlite'])
    const sqlite = folders.get('/home/.codex/sqlite')!

    sqlite.onEvent('codex.db-shm')
    sqlite.onEvent('logs.db')
    expect(onChange).not.toHaveBeenCalled()

    sqlite.onEvent('codex.db-wal')
    sqlite.onEvent('codex.db')
    sqlite.onEvent(null)
    expect(onChange).toHaveBeenCalledTimes(3)

    // An event the platform delivers after the stop tells nothing.
    stop()
    sqlite.onEvent('codex.db')
    expect(onChange).toHaveBeenCalledTimes(3)
    expect(sqlite.closed).toBe(true)
  })

  it('tells a write to a watched file in a real folder, and tolerates a folder that does not exist', async () => {
    const db = join(dir, 'codex.db')
    writeFileSync(db, '')
    const onChange = vi.fn()
    const stop = watchFiles([db, `${db}-wal`, join(dir, 'missing', 'codex.db')], onChange)
    try {
      // macOS starts a folder's watch on another thread after watch() returns, so a write made at once can land before
      // the watch does and never be told: the write is made again on each check until one is.
      await waitUntil(() => {
        writeFileSync(`${db}-wal`, 'frame')
        expect(onChange).toHaveBeenCalled()
      })
    } finally {
      stop()
    }
  })

  it('watches nothing, and throws nothing, when no folder exists', () => {
    const stop = watchFiles([join(dir, 'a', 'codex.db'), join(dir, 'b', 'codex.db-wal')], vi.fn())
    expect(() => stop()).not.toThrow()
  })
})
