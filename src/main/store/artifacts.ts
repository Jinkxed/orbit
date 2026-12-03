import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactVersion } from '../../shared/types'
import { type Access, mayTouch } from '../backgroundAccess'
import { isMissing } from '../fsErrors'
import { iso, stmt, transaction } from './db'

/** Files larger than this are not versioned: hashing them on every run is not worth it. */
export const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024

const CHUNK = 1024 * 1024
const warnedLarge = new Set<string>()

type Hashed = { sha256: string; size: number }

/** How Orbit hashes a file: streamed, so a large file never sits in memory and the main thread stays free. An object, so tests can count hashes. */
export const hasher = {
  file(path: string): Promise<Hashed> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256')
      let size = 0
      createReadStream(path, { highWaterMark: CHUNK })
        .on('data', (chunk) => {
          hash.update(chunk as Buffer)
          size += chunk.length
        })
        .on('error', reject)
        .on('end', () => resolve({ sha256: hash.digest('hex'), size }))
    })
  },
}

/** The SHA-256 of the file at path now, or null when it cannot be read. Never throws. */
export async function sha256OrNull(path: string): Promise<string | null> {
  try {
    return (await hasher.file(path)).sha256
  } catch {
    return null
  }
}

/** The SHA-256 hex of text as UTF-8. */
export const sha256Text = (text: string): string => createHash('sha256').update(text).digest('hex')

/** What a version remembers of its file on disk when recorded: a read whose stat still matches needs no rehash. */
type FileStat = { size: number; mtimeMs: number; ctimeMs: number; ino: number }

const sameStat = (a: FileStat, b: FileStat): boolean =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino

/**
 * The realpath and stat of an existing regular file within the size limit, else null (a large file is logged once).
 * Null, untouched, for a path `access` may not touch (mayTouch), before or after resolving it.
 */
async function versionable(path: string, access: Access): Promise<{ real: string; stat: FileStat } | null> {
  if (!mayTouch(access, path)) return null
  try {
    const real = await realpath(path)
    if (!mayTouch(access, real)) return null
    const st = await stat(real)
    if (!st.isFile()) return null
    if (st.size > MAX_ARTIFACT_BYTES) {
      if (!warnedLarge.has(real)) {
        warnedLarge.add(real)
        console.warn(`Orbit: not versioning ${real} (${st.size} bytes, over ${MAX_ARTIFACT_BYTES})`)
      }
      return null
    }
    return { real, stat: { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino } }
  } catch {
    return null
  }
}

interface VersionRow {
  id: string
  artifact_id: string
  goal_id: string
  path: string
  sha256: string
  size: number
  mtime_ms: number
  ctime_ms: number
  ino: number
  run_id: string
  recorded_at: number
}

const VERSION_COLUMNS = 'v.id, v.artifact_id, a.goal_id, a.path, v.sha256, v.size, v.mtime_ms, v.ctime_ms, v.ino, v.run_id, v.recorded_at'

/**
 * Whether the version's file on disk still holds it. A stat matching the one recorded (size, mtime, ctime and inode)
 * is trusted without reading; a different size is a change without reading (a file grown past MAX_ARTIFACT_BYTES
 * included); otherwise the file is rehashed. A missing or non-regular file is gone; anything unreadable counts as
 * changed. For `background` work a file it may not touch (mayTouchInBackground: a guarded folder Orbit holds no grant
 * for yet) is not looked at and reads as the same: what Orbit last knew of it, never gone or changed on no evidence; a
 * `user` read (a handoff sent, a comparison) checks the disk. Never throws.
 */
async function diskState(r: VersionRow, access: Access): Promise<'same' | 'changed' | 'gone'> {
  if (!mayTouch(access, r.path)) return 'same'
  let st
  try {
    st = await stat(r.path)
  } catch (err) {
    return isMissing(err) ? 'gone' : 'changed'
  }
  if (!st.isFile()) return 'gone'
  if (st.size !== r.size) return 'changed'
  if (sameStat(st, { size: r.size, mtimeMs: r.mtime_ms, ctimeMs: r.ctime_ms, ino: r.ino })) return 'same'
  try {
    return (await hasher.file(r.path)).sha256 === r.sha256 ? 'same' : 'changed'
  } catch {
    return 'changed'
  }
}

const toVersion = (r: VersionRow, changedSince: boolean): ArtifactVersion => ({
  id: r.id,
  artifactId: r.artifact_id,
  goalId: r.goal_id,
  path: r.path,
  sha256: r.sha256,
  size: r.size,
  runId: r.run_id,
  recordedAt: iso(r.recorded_at) as string,
  changedSince,
})

/**
 * Hashes each existing file (streamed, so the main thread stays free) and records it as the artifact's latest
 * version unless it already is, with the file's stat from before the read. A hash seen before (a revert) is bumped to
 * latest; an unchanged latest version takes the new stat. Missing, unreadable, non-regular and oversized files record
 * nothing, as does a path `access` may not touch (versionable). Returns the versions newly recorded or bumped.
 */
export async function recordVersions(db: DatabaseSync, goalId: string, runId: string, paths: string[], access: Access): Promise<ArtifactVersion[]> {
  const out: ArtifactVersion[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    const file = await versionable(p, access)
    if (!file || seen.has(file.real)) continue
    seen.add(file.real)
    let hashed: Hashed
    try {
      hashed = await hasher.file(file.real)
    } catch (err) {
      console.warn(`Orbit: not versioning ${file.real}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    const { sha256, size } = hashed
    // The stat taken before the read: a file that changed while it was read no longer matches it, so reads rehash.
    const { mtimeMs, ctimeMs, ino } = file.stat
    transaction(db, () => {
      stmt(db, 'INSERT OR IGNORE INTO artifacts (id, goal_id, path) VALUES (?, ?, ?)').run(randomUUID(), goalId, file.real)
      const artifact = stmt(db, 'SELECT id FROM artifacts WHERE goal_id = ? AND path = ?').get(goalId, file.real) as { id: string }
      const latest = stmt(
        db,
        'SELECT id, sha256, recorded_at FROM artifact_versions WHERE artifact_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1',
      ).get(artifact.id) as { id: string; sha256: string; recorded_at: number } | undefined
      if (latest?.sha256 === sha256) {
        stmt(db, 'UPDATE artifact_versions SET size = ?, mtime_ms = ?, ctime_ms = ?, ino = ? WHERE id = ?').run(size, mtimeMs, ctimeMs, ino, latest.id)
        return
      }
      // A revert to an earlier hash bumps that version to latest, never later than the version it follows.
      const now = Math.max(Date.now(), (latest?.recorded_at ?? 0) + 1)
      stmt(
        db,
        `INSERT INTO artifact_versions (id, artifact_id, sha256, size, mtime_ms, ctime_ms, ino, run_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id, sha256) DO UPDATE SET run_id = excluded.run_id, recorded_at = excluded.recorded_at,
           size = excluded.size, mtime_ms = excluded.mtime_ms, ctime_ms = excluded.ctime_ms, ino = excluded.ino`,
      ).run(randomUUID(), artifact.id, sha256, size, mtimeMs, ctimeMs, ino, runId, now)
      const row = stmt(
        db,
        `SELECT ${VERSION_COLUMNS} FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id WHERE v.artifact_id = ? AND v.sha256 = ?`,
      ).get(artifact.id, sha256) as unknown as VersionRow
      out.push(toVersion(row, false))
    })
  }
  return out
}

/**
 * The latest version of each of the goal's artifacts whose file still exists, flagged changedSince when the file
 * on disk no longer holds it (see diskState, for `access`: unchanged files are not reread).
 */
export async function currentVersions(db: DatabaseSync, goalId: string, access: Access): Promise<ArtifactVersion[]> {
  const rows = stmt(
    db,
    `SELECT ${VERSION_COLUMNS}
     FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id
     WHERE a.goal_id = ?
       AND v.rowid = (SELECT v2.rowid FROM artifact_versions v2 WHERE v2.artifact_id = a.id ORDER BY v2.recorded_at DESC, v2.rowid DESC LIMIT 1)
     ORDER BY a.path`,
  ).all(goalId) as unknown as VersionRow[]
  const states = await Promise.all(rows.map((r) => diskState(r, access)))
  return rows.flatMap((r, i) => (states[i] === 'gone' ? [] : [toVersion(r, states[i] === 'changed')]))
}

/**
 * The goal's versions with these ids (other goals' versions are never returned), flagged changedSince when the file
 * on disk no longer holds the version, or is gone (diskState, for `access`). Ids that are not this goal's are simply
 * absent.
 */
export async function versionsById(db: DatabaseSync, goalId: string, ids: string[], access: Access): Promise<Map<string, ArtifactVersion>> {
  const select = stmt(db, `SELECT ${VERSION_COLUMNS} FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id WHERE v.id = ? AND a.goal_id = ?`)
  const rows = ids.flatMap((id) => {
    const r = select.get(id, goalId) as unknown as VersionRow | undefined
    return r ? [r] : []
  })
  const states = await Promise.all(rows.map((r) => diskState(r, access)))
  return new Map(rows.map((r, i) => [r.id, toVersion(r, states[i] !== 'same')]))
}

/**
 * The latest version of each of the goal's files that the run recorded, flagged changedSince when it is no longer
 * what the file holds: a later version was recorded (a later run edited it), or the file on disk changed or is gone
 * (diskState, for `access`).
 */
export async function runLatestVersions(db: DatabaseSync, goalId: string, runId: string, access: Access): Promise<ArtifactVersion[]> {
  const rows = stmt(
    db,
    `SELECT ${VERSION_COLUMNS},
       v.rowid = (SELECT v2.rowid FROM artifact_versions v2 WHERE v2.artifact_id = a.id ORDER BY v2.recorded_at DESC, v2.rowid DESC LIMIT 1) AS latest
     FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id
     WHERE a.goal_id = ? AND v.run_id = ?
       AND v.rowid = (SELECT v3.rowid FROM artifact_versions v3 WHERE v3.artifact_id = a.id AND v3.run_id = ? ORDER BY v3.recorded_at DESC, v3.rowid DESC LIMIT 1)
     ORDER BY a.path`,
  ).all(goalId, runId, runId) as unknown as (VersionRow & { latest: number })[]
  const states = await Promise.all(rows.map((r) => (r.latest ? diskState(r, access) : 'changed')))
  return rows.map((r, i) => toVersion(r, states[i] !== 'same'))
}

/** Whether the run recorded any file version (current or since superseded) in any goal. */
export function runRecordedVersions(db: DatabaseSync, runId: string): boolean {
  return stmt(db, 'SELECT 1 FROM artifact_versions WHERE run_id = ? LIMIT 1').get(runId) !== undefined
}
