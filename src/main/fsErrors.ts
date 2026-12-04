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

/** Whether a path is there (stat: a symlink counts by what it points to). False when it is missing; any other failure throws. */
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}
