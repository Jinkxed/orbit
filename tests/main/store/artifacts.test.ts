// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { currentVersions, hasher, MAX_ARTIFACT_BYTES, recordVersions, runLatestVersions, versionsById } from '../../../src/main/store/artifacts'
import { openDb } from '../../../src/main/store/db'
import { createGoal } from '../../../src/main/store/goals'
import { createStepAndRun } from '../../../src/main/store/runs'


/** A file's SHA-256, read directly. */
const hashFile = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-art-')))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

function setup() {
  const db = openDb(dbPath())
  const mk = (title: string, folder: string) => {
    const goal = createGoal(db, { title, icon: 'rocket', color: 'blue' })
    const run = createStepAndRun(db, { goalId: goal.id, instruction: 'go', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder } as Parameters<typeof createStepAndRun>[1])
    return { goal, run }
  }
  return { db, mk }
}

describe('artifact versions', () => {
  it('a revert A, B, A makes A current again with the latest run and no changedSince', async () => {
    const { db, mk } = setup()
    const r1 = mk('A', root)
    const f = join(root, 'a.txt')
    writeFileSync(f, 'A')
    await recordVersions(db, r1.goal.id, r1.run.id, [f], 'background')
    writeFileSync(f, 'B')
    await recordVersions(db, r1.goal.id, r1.run.id, [f], 'background')
    writeFileSync(f, 'A')
    const run3 = createStepAndRun(db, { goalId: r1.goal.id, instruction: 'again', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    const bumped = await recordVersions(db, r1.goal.id, run3.id, [f], 'background')
    expect(bumped).toHaveLength(1)
    const cur = await currentVersions(db, r1.goal.id, 'user')
    expect(cur).toHaveLength(1)
    expect(cur[0]).toMatchObject({ sha256: hashFile(f), runId: run3.id, changedSince: false })
    expect(await recordVersions(db, r1.goal.id, run3.id, [f], 'background')).toEqual([])
    db.close()
  })

  it('an unreadable file does not abort the batch', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const bad = join(root, 'bad.txt')
    const good = join(root, 'good.txt')
    writeFileSync(bad, 'x')
    writeFileSync(good, 'y')
    chmodSync(bad, 0)
    try {
      const out = await recordVersions(db, goal.id, run.id, [bad, good], 'background')
      expect(out.map((v) => v.path)).toEqual([good])
    } finally {
      chmodSync(bad, 0o644)
    }
    db.close()
  })


  it('records a version per changed file and skips an identical hash', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'plan.md')
    writeFileSync(f, 'one')
    const first = await recordVersions(db, goal.id, run.id, [f, join(root, 'missing.md')], 'background')
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ goalId: goal.id, runId: run.id, size: 3, changedSince: false })
    expect(first[0]!.sha256).toBe(hashFile(f))
    expect(await recordVersions(db, goal.id, run.id, [f], 'background')).toEqual([])
    writeFileSync(f, 'two!')
    const changed = await recordVersions(db, goal.id, run.id, [f, f], 'background')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.size).toBe(4)
    db.close()
  })

  it('currentVersions returns the latest version and flags a file changed on disk', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'a.txt')
    const gone = join(root, 'gone.txt')
    writeFileSync(f, 'v1')
    writeFileSync(gone, 'x')
    await recordVersions(db, goal.id, run.id, [f, gone], 'background')
    writeFileSync(f, 'v2')
    await recordVersions(db, goal.id, run.id, [f], 'background')
    let cur = await currentVersions(db, goal.id, 'user')
    expect(cur.map((v) => [v.path.endsWith('a.txt'), v.changedSince])).toContainEqual([true, false])
    expect(cur).toHaveLength(2)
    writeFileSync(f, 'edited later')
    rmSync(gone)
    cur = await currentVersions(db, goal.id, 'user')
    expect(cur).toHaveLength(1)
    expect(cur[0]).toMatchObject({ changedSince: true, size: 2 })
    db.close()
  })

  it('stores realpath-resolved paths so a symlink and its target are one artifact', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    mkdirSync(join(root, 'd'))
    const f = join(root, 'd', 'f.txt')
    writeFileSync(f, 'x')
    const link = join(root, 'link.txt')
    symlinkSync(f, link)
    expect(await recordVersions(db, goal.id, run.id, [f], 'background')).toHaveLength(1)
    expect(await recordVersions(db, goal.id, run.id, [link], 'background')).toEqual([])
    expect(await currentVersions(db, goal.id, 'user')).toHaveLength(1)
    db.close()
  })

  it('two goals sharing a folder keep separate artifacts', async () => {
    const { db, mk } = setup()
    const a = mk('A', root)
    const b = mk('B', root)
    const f = join(root, 'shared.md')
    writeFileSync(f, 'same')
    expect(await recordVersions(db, a.goal.id, a.run.id, [f], 'background')).toHaveLength(1)
    expect(await recordVersions(db, b.goal.id, b.run.id, [f], 'background')).toHaveLength(1)
    writeFileSync(f, 'moved on')
    await recordVersions(db, a.goal.id, a.run.id, [f], 'background')
    expect((await currentVersions(db, a.goal.id, 'user'))[0]).toMatchObject({ goalId: a.goal.id, changedSince: false, size: 8 })
    expect((await currentVersions(db, b.goal.id, 'user'))[0]).toMatchObject({ goalId: b.goal.id, changedSince: true, size: 4 })
    expect(new Set([...await currentVersions(db, a.goal.id, 'user'), ...await currentVersions(db, b.goal.id, 'user')].map((v) => v.artifactId)).size).toBe(2)
    db.close()
  })

  it('skips files over 50 MB without recording them', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const big = join(root, 'big.bin')
    writeFileSync(big, '')
    truncateSync(big, 50 * 1024 * 1024 + 1)
    expect(await recordVersions(db, goal.id, run.id, [big], 'background')).toEqual([])
    expect(await currentVersions(db, goal.id, 'user')).toEqual([])
    db.close()
  })
})

describe('artifact hashing', () => {
  afterEach(() => vi.restoreAllMocks())

  it('trusts an unchanged stat without reading, flags a size change without reading, and rehashes a same-size edit', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'a.txt')
    const g = join(root, 'b.txt')
    writeFileSync(f, 'one')
    writeFileSync(g, 'two')
    await recordVersions(db, goal.id, run.id, [f, g], 'background')
    const spy = vi.spyOn(hasher, 'file')
    expect((await currentVersions(db, goal.id, 'user')).map((v) => v.changedSince)).toEqual([false, false])
    expect((await currentVersions(db, goal.id, 'user')).map((v) => v.changedSince)).toEqual([false, false])
    expect(spy).not.toHaveBeenCalled()
    writeFileSync(f, 'one, edited')
    expect((await currentVersions(db, goal.id, 'user')).map((v) => v.changedSince)).toEqual([true, false])
    expect(spy).not.toHaveBeenCalled()
    writeFileSync(g, 'TWO')
    expect((await currentVersions(db, goal.id, 'user')).map((v) => v.changedSince)).toEqual([true, true])
    expect(spy).toHaveBeenCalledTimes(1)
    // Same bytes back with a new mtime: rehashed, and it matches again.
    writeFileSync(g, 'two')
    expect((await currentVersions(db, goal.id, 'user')).map((v) => v.changedSince)).toEqual([true, false])
    db.close()
  })

  it('a same-size rewrite that keeps the mtime counts as changed when its ctime or inode moved', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const at = 1_700_000_000
    const f = join(root, 'ctime.txt')
    const g = join(root, 'ino.txt')
    for (const p of [f, g]) {
      writeFileSync(p, 'aaaa')
      utimesSync(p, at, at)
    }
    await recordVersions(db, goal.id, run.id, [f, g], 'background')
    const before = { f: statSync(f), g: statSync(g) }
    // In place: same inode, same size, mtime put back; only the ctime moved.
    writeFileSync(f, 'bbbb')
    utimesSync(f, at, at)
    // Replaced by rename: a new inode with the same size and mtime.
    const tmp = join(root, 'tmp.txt')
    writeFileSync(tmp, 'cccc')
    utimesSync(tmp, at, at)
    renameSync(tmp, g)
    expect(statSync(f)).toMatchObject({ size: 4, mtimeMs: before.f.mtimeMs, ino: before.f.ino })
    expect(statSync(g)).toMatchObject({ size: 4, mtimeMs: before.g.mtimeMs })
    expect(statSync(g).ino).not.toBe(before.g.ino)
    const versions = await currentVersions(db, goal.id, 'user')
    expect(versions.map((v) => [v.path, v.changedSince])).toEqual([
      [f, true],
      [g, true],
    ])
    expect([...(await versionsById(db, goal.id, versions.map((v) => v.id), 'user')).values()].map((v) => v.changedSince)).toEqual([true, true])
    db.close()
  })

  it('an unreadable file counts as changed on both read paths and never throws', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'locked.txt')
    writeFileSync(f, 'secret')
    const [v] = await recordVersions(db, goal.id, run.id, [f], 'background')
    chmodSync(f, 0)
    try {
      expect(await currentVersions(db, goal.id, 'user')).toEqual([expect.objectContaining({ id: v!.id, changedSince: true })])
      expect((await versionsById(db, goal.id, [v!.id], 'user')).get(v!.id)).toMatchObject({ changedSince: true })
    } finally {
      chmodSync(f, 0o644)
    }
    db.close()
  })

  it('a file now over the size limit is changedSince without being read', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'grows.bin')
    writeFileSync(f, 'small')
    const [v] = await recordVersions(db, goal.id, run.id, [f], 'background')
    truncateSync(f, MAX_ARTIFACT_BYTES + 1)
    const spy = vi.spyOn(hasher, 'file')
    expect(await currentVersions(db, goal.id, 'user')).toEqual([expect.objectContaining({ changedSince: true })])
    expect((await versionsById(db, goal.id, [v!.id], 'user')).get(v!.id)).toMatchObject({ changedSince: true })
    expect(spy).not.toHaveBeenCalled()
    db.close()
  })

  it('recordVersions hashes with a stream and yields to the event loop', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('A', root)
    const f = join(root, 'a.txt')
    writeFileSync(f, 'x'.repeat(4096))
    const spy = vi.spyOn(hasher, 'file')
    let yielded = false
    const pending = recordVersions(db, goal.id, run.id, [f], 'background')
    setImmediate(() => (yielded = true))
    expect(await pending).toHaveLength(1)
    expect(yielded).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
    db.close()
  })
})

describe('artifact versions in folders background work may not touch', () => {
  const guardedOnly = (guarded: string) => (path: string) => !path.startsWith(guarded)

  it('for background work, records nothing there, nor through a link that resolves there, and never hashes it', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('G', root)
    const guarded = join(root, 'guarded')
    mkdirSync(guarded)
    const inside = join(guarded, 'a.txt')
    writeFileSync(inside, 'A')
    const link = join(root, 'link.txt')
    symlinkSync(inside, link)
    const open = join(root, 'b.txt')
    writeFileSync(open, 'B')
    // A link there that leads out: never even resolved, so its target is not recorded through it.
    const target = join(root, 'c.txt')
    writeFileSync(target, 'C')
    const outward = join(guarded, 'out.txt')
    symlinkSync(target, outward)
    setBackgroundAccess(guardedOnly(guarded))
    const spy = vi.spyOn(hasher, 'file')
    const recorded = await recordVersions(db, goal.id, run.id, [inside, link, outward, open], 'background')
    expect(recorded.map((v) => v.path)).toEqual([open])
    expect(spy.mock.calls.map(([p]) => p)).toEqual([open])
    spy.mockRestore()
    db.close()
  })

  it('for user work, records a file there as usual', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('G', root)
    const guarded = join(root, 'guarded')
    mkdirSync(guarded)
    const inside = join(guarded, 'a.txt')
    writeFileSync(inside, 'A')
    setBackgroundAccess(guardedOnly(guarded))
    expect((await recordVersions(db, goal.id, run.id, [inside], 'user')).map((v) => v.path)).toEqual([inside])
    db.close()
  })

  it('for background work a recorded file there reads as the same, never gone or changed; a user read checks the disk', async () => {
    const { db, mk } = setup()
    const { goal, run } = mk('G', root)
    const guarded = join(root, 'guarded')
    mkdirSync(guarded)
    const kept = join(guarded, 'kept.txt')
    const edited = join(guarded, 'edited.txt')
    writeFileSync(kept, 'K')
    writeFileSync(edited, 'A')
    const [, v] = await recordVersions(db, goal.id, run.id, [kept, edited], 'background')
    // Since then one was deleted and one edited: a check would call them gone and changed.
    rmSync(kept)
    writeFileSync(edited, 'B, longer')
    setBackgroundAccess(guardedOnly(guarded))
    const spy = vi.spyOn(hasher, 'file')
    expect((await currentVersions(db, goal.id, 'background')).map((c) => [c.path, c.changedSince])).toEqual([[edited, false], [kept, false]])
    expect((await versionsById(db, goal.id, [v!.id], 'background')).get(v!.id)?.changedSince).toBe(false)
    expect((await runLatestVersions(db, goal.id, run.id, 'background')).map((c) => c.changedSince)).toEqual([false, false])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    // Chad's own reads (a handoff sent, a comparison) look: one is gone, the other changed.
    expect((await currentVersions(db, goal.id, 'user')).map((c) => [c.path, c.changedSince])).toEqual([[edited, true]])
    expect((await versionsById(db, goal.id, [v!.id], 'user')).get(v!.id)?.changedSince).toBe(true)
    expect((await runLatestVersions(db, goal.id, run.id, 'user')).map((c) => c.changedSince)).toEqual([true, true])
    db.close()
  })
})
