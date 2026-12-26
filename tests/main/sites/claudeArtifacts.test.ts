// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { claudeArtifactsReader } from '../../../src/main/sites/claudeArtifacts'
import { sessionOfIn } from '../../../src/main/sites/index'
import { recordArtifacts, storedArtifacts } from '../../../src/main/store/claudeArtifacts'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { noArtifactFinds, type ArtifactFinds } from '../../../src/main/tickets/claudeArtifacts'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-artifacts-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const A = 'https://claude.ai/artifact/AAAAAAAAAAAAAAAAAAAAAA'
const B = 'https://claude.ai/artifact/BBBBBBBBBBBBBBBBBBBBBB'
const T = Date.parse('2026-12-07T10:00:00.000Z')
const finds = (over: Partial<ArtifactFinds>): ArtifactFinds => ({ ...noArtifactFinds(), ...over })
const shown = () => storedArtifacts(db).map((a) => [a.url, a.title, a.publishedAt, a.sessionId])

describe('recordArtifacts', () => {
  it('keeps the newest publish and the newest title, whatever order the records are read in', () => {
    expect(recordArtifacts(db, finds({ published: [{ url: A, title: 'Newer title', at: T + 2, by: 's2' }] }))).toBe(true)
    // An older record read after: its publish and its title are older, so nothing moves.
    expect(recordArtifacts(db, finds({ published: [{ url: A, title: 'Older title', at: T, by: 's1' }] }))).toBe(false)
    expect(shown()).toEqual([[A, 'Newer title', T + 2, 's2']])
    // A newer update with no title moves the publish and keeps the title.
    expect(recordArtifacts(db, finds({ published: [{ url: A, title: null, at: T + 5, by: 's3' }] }))).toBe(true)
    expect(shown()).toEqual([[A, 'Newer title', T + 5, 's3']])
    // A newer read gives the page's own title.
    expect(recordArtifacts(db, finds({ titles: [{ url: A, title: 'Real title', at: T + 6 }] }))).toBe(true)
    expect(shown()).toEqual([[A, 'Real title', T + 5, 's3']])
  })

  it('a title read before any publish is kept for it, and lists nothing on its own', () => {
    // Nothing listed changed, so the windows are not told.
    expect(recordArtifacts(db, finds({ titles: [{ url: B, title: 'Someone else\'s page', at: T }] }))).toBe(false)
    expect(shown()).toEqual([])
    recordArtifacts(db, finds({ published: [{ url: B, title: null, at: T + 1, by: 's1' }] }))
    expect(shown()).toEqual([[B, "Someone else's page", T + 1, 's1']])
  })

  it('a newer delete hides a page until a still newer publish', () => {
    recordArtifacts(db, finds({ published: [{ url: A, title: 'A', at: T, by: 's1' }, { url: B, title: 'B', at: T + 1, by: 's1' }] }))
    expect(recordArtifacts(db, finds({ deleted: [{ url: A, at: T + 2 }] }))).toBe(true)
    expect(shown().map((r) => r[0])).toEqual([B])
    // A delete older than the publish it follows in reading order leaves the page shown.
    expect(recordArtifacts(db, finds({ deleted: [{ url: B, at: T }] }))).toBe(false)
    expect(shown().map((r) => r[0])).toEqual([B])
    recordArtifacts(db, finds({ published: [{ url: A, title: null, at: T + 3, by: 's2' }] }))
    expect(shown().map((r) => r[0])).toEqual([A, B])
  })
})

it('a delete at the same moment as the publish it follows hides the page', () => {
  recordArtifacts(db, finds({ published: [{ url: A, title: 'A', at: T, by: 's1' }], deleted: [{ url: A, at: T }] }))
  expect(shown()).toEqual([])
})

it('a delete read before an older publish keeps the page hidden', () => {
  recordArtifacts(db, finds({ deleted: [{ url: A, at: T + 5 }] }))
  recordArtifacts(db, finds({ published: [{ url: A, title: 'A', at: T + 1, by: 's1' }] }))
  expect(shown()).toEqual([])
})

describe('claudeArtifactsReader', () => {
  it('lists each page newest first, with the Orbit session that published it when Orbit lists that session', async () => {
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef: 's-listed', title: 'Publishing session', folder: root, firstMessage: '', lastActivityAt: T })
    recordArtifacts(
      db,
      finds({
        published: [
          { url: A, title: 'Plan', at: T, by: 's-listed' },
          { url: B, title: null, at: T + 1, by: 's-unknown' },
        ],
      }),
    )
    const shortcuts = await claudeArtifactsReader(db, () => { throw new Error('Unnecessary session lookup') }).read('pins')
    expect(shortcuts.map(s => s.url)).toEqual([B, A])
    const sites = await claudeArtifactsReader(db, sessionOfIn(db)).read()
    expect(sites.map((s) => [s.key, s.provider, s.title, s.url, s.updatedAt])).toEqual([
      [`claude-artifacts:${B}`, 'claude', 'Artifact BBBBBBBBBBBBBBBBBBBBBB', B, new Date(T + 1).toISOString()],
      [`claude-artifacts:${A}`, 'claude', 'Plan', A, new Date(T).toISOString()],
    ])
    expect(sites[0]!.session).toBeNull()
    expect(sites[1]!.session).toEqual({ ref: { type: 'outside', id }, title: 'Publishing session' })
  })
})
