import type { Stats } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** True for a filesystem error saying the path, or a folder on it, does not exist (ENOENT, ENOTDIR). */
export function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** True for a filesystem error saying the path exists but cannot be read as a file (EACCES, EPERM, EISDIR). */
export function isUnreadable(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EISDIR'
}

/** A path's stat (a symlink counts by what it points to); null when it is missing. Any other failure throws. */
export async function statOf(path: string): Promise<Stats | null> {
  try {
    return await stat(path)
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** A path's size in bytes (stat); null when it is missing. Any other failure throws. */
export async function sizeOf(path: string): Promise<number | null> {
  return (await statOf(path))?.size ?? null
}

/** Whether a path is there (stat: a symlink counts by what it points to). False when it is missing; any other failure throws. */
export async function exists(path: string): Promise<boolean> {
  return (await sizeOf(path)) !== null
}

/** The subfolders of `dir`, as paths; none when it is missing. Any other failure throws. */
export async function subdirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(dir, e.name))
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}
