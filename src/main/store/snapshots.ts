import { randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { DatabaseSync } from 'node:sqlite'
import { FILE_CHANGED, FILE_GONE } from '../context/packet'
import { orbitHome } from '../paths'
import type { ArtifactVersion } from '../../shared/types'
import { sha256OrNull, versionsById } from './artifacts'

/** Whether the file exists and hashes to sha256. Never throws. */
const holds = async (path: string, sha256: string): Promise<boolean> => (await sha256OrNull(path)) === sha256

/**
 * A read-only, content-addressed copy of one of the goal's file versions at <orbitHome>/snapshots/<sha256>/<basename>.
 * Takes the version's id, or the version already resolved for this goal. Throws FILE_GONE when the version is not
 * this goal's or its file is missing, and FILE_CHANGED when the file no longer hashes to the version. Written once: an
 * existing snapshot whose bytes still hash to its address is reused, anything else at that address is replaced
 * atomically.
 */
export async function snapshotVersion(
  db: DatabaseSync,
  goalId: string,
  version: string | ArtifactVersion,
): Promise<{ path: string; sha256: string }> {
  const v = typeof version === 'string' ? (await versionsById(db, goalId, [version], 'user')).get(version) : version
  if (!v) throw new Error(FILE_GONE)
  // Hash the bytes as they are now, not the recorded stat: the snapshot must be exactly the version. Only a regular
  // file is read.
  const isFile = await stat(v.path).then((st) => st.isFile(), () => false)
  const sha256 = isFile ? await sha256OrNull(v.path) : null
  if (sha256 === null) throw new Error(FILE_GONE)
  if (sha256 !== v.sha256) throw new Error(FILE_CHANGED)

  const dir = join(orbitHome(), 'snapshots', sha256)
  const path = join(dir, basename(v.path))
  if (await holds(path, sha256)) return { path, sha256 }
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${randomUUID()}.tmp`)
  try {
    await copyFile(v.path, tmp)
    // The copy, not the source, is what gets addressed: a file edited between the hash and the copy is rejected.
    if (!(await holds(tmp, sha256))) throw new Error(FILE_CHANGED)
    await chmod(tmp, 0o444)
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
  return { path, sha256 }
}

/** How much of a snapshot the comparison panel shows. */
export const SNAPSHOT_TEXT_LIMIT = 200 * 1024
/** A NUL byte this early marks a file as binary. */
const BINARY_PROBE = 8 * 1024

/** A snapshot's first 200 KB as UTF-8 text (cut at a character boundary), flagged when cut; null text for a binary file (a NUL in its first 8 KB). */
export async function readSnapshotText(path: string): Promise<{ text: string | null; truncated: boolean }> {
  const fh = await open(path, 'r')
  try {
    const size = (await fh.stat()).size
    const buf = Buffer.alloc(Math.min(size, SNAPSHOT_TEXT_LIMIT))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const bytes = buf.subarray(0, bytesRead)
    if (bytes.subarray(0, BINARY_PROBE).includes(0)) return { text: null, truncated: false }
    const truncated = size > SNAPSHOT_TEXT_LIMIT
    // A cut can land inside a character: the decoder holds back an incomplete trailing one rather than decode half of it.
    return { text: truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8'), truncated }
  } finally {
    await fh.close()
  }
}
