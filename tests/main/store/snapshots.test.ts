// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FILE_CHANGED, FILE_GONE } from '../../../src/main/context/packet'
import { dbPath } from '../../../src/main/paths'
import { recordVersions } from '../../../src/main/store/artifacts'
import { openDb } from '../../../src/main/store/db'
import { createGoal } from '../../../src/main/store/goals'
import { createStepAndRun } from '../../../src/main/store/runs'
import { readSnapshotText, SNAPSHOT_TEXT_LIMIT, snapshotVersion } from '../../../src/main/store/snapshots'

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-snap-')))
  process.env['ORBIT_HOME'] = root
})
afterEach(() => {
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

async function setup(content = 'hello') {
  const db = openDb(dbPath())
  const goal = createGoal(db, { title: 'G', icon: 'rocket', color: 'blue' })
  const run = createStepAndRun(db, { goalId: goal.id, instruction: 'go', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root } as Parameters<typeof createStepAndRun>[1])
  const file = join(root, 'doc.md')
  writeFileSync(file, content)
  const [v] = await recordVersions(db, goal.id, run.id, [file], 'background')
  return { db, goal, run, file, version: v! }
}

describe('snapshotVersion', () => {
  it('writes a read-only content-addressed copy', async () => {
    const { db, goal, version } = await setup('hello')
    const snap = await snapshotVersion(db, goal.id, version.id)
    expect(snap.sha256).toBe(sha('hello'))
    expect(snap.path).toBe(join(root, 'snapshots', sha('hello'), 'doc.md'))
    expect(readFileSync(snap.path, 'utf8')).toBe('hello')
    expect(statSync(snap.path).mode & 0o777).toBe(0o444)
    db.close()
  })

  it('rejects a file edited since the version', async () => {
    const { db, goal, file, version } = await setup('hello')
    writeFileSync(file, 'edited')
    await expect(snapshotVersion(db, goal.id, version.id)).rejects.toThrow(FILE_CHANGED)
    db.close()
  })

  it('rejects a deleted file', async () => {
    const { db, goal, file, version } = await setup('hello')
    rmSync(file)
    await expect(snapshotVersion(db, goal.id, version.id)).rejects.toThrow(FILE_GONE)
    db.close()
  })

  it("rejects another goal's version id", async () => {
    const { db, version } = await setup('hello')
    const other = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' })
    await expect(snapshotVersion(db, other.id, version.id)).rejects.toThrow(FILE_GONE)
    await expect(snapshotVersion(db, other.id, 'no-such-version')).rejects.toThrow(FILE_GONE)
    db.close()
  })

  it('reuses an existing snapshot', async () => {
    const { db, goal, version } = await setup('hello')
    const a = await snapshotVersion(db, goal.id, version.id)
    const before = statSync(a.path)
    const b = await snapshotVersion(db, goal.id, version.id)
    expect(b).toEqual(a)
    expect(statSync(b.path).ino).toBe(before.ino)
    expect(statSync(b.path).mtimeMs).toBe(before.mtimeMs)
    db.close()
  })

  it('replaces a snapshot whose bytes no longer match its address', async () => {
    const { db, goal, version } = await setup('hello')
    const a = await snapshotVersion(db, goal.id, version.id)
    const { chmodSync } = await import('node:fs')
    chmodSync(a.path, 0o644)
    writeFileSync(a.path, 'tampered')
    const b = await snapshotVersion(db, goal.id, version.id)
    expect(readFileSync(b.path, 'utf8')).toBe('hello')
    expect(statSync(b.path).mode & 0o777).toBe(0o444)
    db.close()
  })
})

describe('readSnapshotText', () => {
  it('reads a text snapshot whole', async () => {
    const file = join(root, 'a.md')
    writeFileSync(file, 'Basic 10, Pro 20')
    expect(await readSnapshotText(file)).toEqual({ text: 'Basic 10, Pro 20', truncated: false })
  })

  it('reads only the first 200 KB of a large snapshot', async () => {
    const file = join(root, 'big.txt')
    writeFileSync(file, 'x'.repeat(SNAPSHOT_TEXT_LIMIT + 10))
    const out = await readSnapshotText(file)
    expect(SNAPSHOT_TEXT_LIMIT).toBe(200 * 1024)
    expect(out.truncated).toBe(true)
    expect(out.text).toHaveLength(SNAPSHOT_TEXT_LIMIT)
  })

  for (const [char, before] of [['\u20AC', 1], ['\u20AC', 2], ['\u{1F600}', 1], ['\u{1F600}', 3], ['\u00E9', 1]] as const) {
    it(`cuts a large snapshot before a ${Buffer.byteLength(char)}-byte character split ${before} byte(s) in`, async () => {
      const file = join(root, 'utf8.txt')
      const head = 'x'.repeat(SNAPSHOT_TEXT_LIMIT - before)
      writeFileSync(file, `${head}${char}${'y'.repeat(10)}`)
      const out = await readSnapshotText(file)
      expect(out.truncated).toBe(true)
      expect(out.text).toBe(head)
      expect(out.text).not.toContain('\uFFFD')
    })
  }

  it('keeps a character that ends exactly at the limit', async () => {
    const file = join(root, 'exact.txt')
    const head = `${'x'.repeat(SNAPSHOT_TEXT_LIMIT - 3)}\u20AC`
    writeFileSync(file, `${head}tail`)
    expect((await readSnapshotText(file)).text).toBe(head)
  })

  it('returns no text for a binary snapshot', async () => {
    const file = join(root, 'img.png')
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x00, 0x47]))
    expect(await readSnapshotText(file)).toEqual({ text: null, truncated: false })
  })
})
