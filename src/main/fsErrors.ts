import { stat } from 'node:fs/promises'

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

/** A path's size in bytes (stat); null when it is missing. Any other failure throws. */
export async function sizeOf(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** Whether a path is there (stat: a symlink counts by what it points to). False when it is missing; any other failure throws. */
export async function exists(path: string): Promise<boolean> {
  return (await sizeOf(path)) !== null
}
