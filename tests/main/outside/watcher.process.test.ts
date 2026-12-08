// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isCoworkSessionWrite } from '../../../src/main/cowork/paths'
import { dbPath } from '../../../src/main/paths'
import { SessionWatcher } from '../../../src/main/outside/watcher'
import { openDb } from '../../../src/main/store/db'
import { waitUntil } from '../../processes'
import { watcherDeps } from './fakeSources'

/**
 * The watcher on a real fs.watch (FSEvents), in the processes stage: an event arrives when the OS delivers it, so each
 * wait is on the event (waitUntil), never a clock. Where the OS refuses the watch (EMFILE in a restricted sandbox), the
 * watcher's own answer is to fall back to its periodic scan, so that is what the test checks there instead.
 */

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-watcher-real-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

it("really watches Cowork's folder by the paths FSEvents reports: a session record scans, a backup alone does not (or, with the watch refused, the periodic scan lists)", async () => {
  const cowork = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-watch-cowork-')))
  // A watch that fails, started or later, settles this, which ends the waits with its message.
  let watchFailed!: (err: Error) => void
  const failed = new Promise<never>((_, reject) => (watchFailed = reject))
  failed.catch(() => {})
  try {
    const session = join(cowork, 'acct', 'org', 'local_x')
    mkdirSync(join(session, '.claude', 'backups'), { recursive: true })
    const seen: { path: string; taken: boolean }[] = []
    const accepts = (rel: string) => {
      const taken = isCoworkSessionWrite(rel)
      seen.push({ path: rel, taken })
      return taken
    }
    let listings = 0
    let pauses = 0
    const w = new SessionWatcher(
      db,
      watcherDeps({
        listClaude: async () => (listings++, []),
        listCodex: async () => [],
        housekeeper: () => null,
        onChange: () => {},
        log: (m) => {
          if (m.includes('failed')) watchFailed(new Error(m))
        },
        folders: [{ provider: 'claude', dir: cowork, accepts }],
        // Counts the pauses writes start: one only for a write the folder takes.
        setTimeout: (fn, ms) => (pauses++, setTimeout(fn, ms)),
        // The periodic scan, run by hand: never a real minute.
        setInterval: (fn) => ((tick = fn), { unref() {} } as unknown as NodeJS.Timeout),
        clearInterval: () => {},
      }),
    )
    let tick: (() => void) | null = null
    w.watchFolders()
    /** The OS refused the watch: the watcher said so and falls back to its periodic scan, which still lists. */
    const fallsBack = async (refused: Error) => {
      expect(refused.message).toMatch(/update each minute/)
      w.start()
      await waitUntil(() => expect(listings).toBeGreaterThan(0))
      const before = listings
      tick!()
      await waitUntil(() => expect(listings).toBe(before + 1))
    }
    const refusal = failed.then(
      () => null,
      (err: Error) => err,
    )
    try {
      // Written until the watch reports it: the stream starts when FSEvents starts it, not on a clock.
      const backup = join(session, '.claude', 'backups', 'state.json')
      try {
        await waitUntil(() => {
          writeFileSync(backup, '{}')
          expect(seen.map((s) => s.path)).toContain('acct/org/local_x/.claude/backups/state.json')
        }, failed)
        expect(seen.filter((s) => s.taken)).toEqual([])
        expect(pauses).toBe(0)
        writeFileSync(join(cowork, 'acct', 'org', 'local_x.json'), '{}')
        await waitUntil(() => expect(listings).toBe(1), failed)
        expect(seen).toContainEqual({ path: 'acct/org/local_x.json', taken: true })
      } catch (err) {
        // Only the watch's own refusal, at any point, turns the check to the fallback; any other failure stands.
        const refused = await Promise.race([refusal, Promise.resolve(null)])
        if (!refused) throw err
        await fallsBack(refused)
      }
    } finally {
      w.stop()
    }
  } finally {
    rmSync(cowork, { recursive: true, force: true })
  }
})
