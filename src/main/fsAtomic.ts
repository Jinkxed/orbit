import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isMissing } from './fsErrors'

/** Writes a script (0755) only when its content or mode differs, so an unchanged script keeps its file. */
export async function writeScript(path: string, content: string): Promise<void> {
  try {
    const [text, st] = await Promise.all([readFile(path, 'utf8'), stat(path)])
    if (text === content && (st.mode & 0o777) === 0o755) return
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  await writeFileAtomic(path, content, 0o755)
}

/**
 * Writes `data` to `path` atomically with `mode`: a temp file beside it, chmod, then renamed over it, so a reader sees
 * the old file or the new one, never a partial write. The folder is created when missing; the temp file is removed
 * when any step fails.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode: number): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const tmp = tempBeside(path)
  try {
    await writeFile(tmp, data, { mode })
    await chmod(tmp, mode)
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}

/**
 * writeFileAtomic, synchronously, for a process with nothing else to do meanwhile (a keeper). The folder must exist: a
 * folder removed meanwhile (a keeper's, once Orbit took its exit) is not made again.
 */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, mode: number): void {
  const tmp = tempBeside(path)
  try {
    writeFileSync(tmp, data, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

/** A temp file name beside `path`, unique, so two writers of the same file never share one. */
const tempBeside = (path: string): string => join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)

/** Makes `dir` (and the folders above it) when missing, then 0700: mkdir's mode applies only to a folder it creates. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** Writes `value` as JSON (and a newline) to `path`, 0600 and atomically, its folder made first (ensurePrivateDir). */
export function writePrivateJson(path: string, value: unknown): void {
  ensurePrivateDir(dirname(path))
  writeFileAtomicSync(path, `${JSON.stringify(value)}\n`, 0o600)
}

/** This process's user id: -1 where the platform has none, which no file's owner matches. */
export const currentUid = (): number => process.getuid?.() ?? -1

/**
 * Why `dir` is not a folder only this user can reach, or null when it is: a folder itself (not a symlink to one), owned
 * by this user, mode 0700. Throws when it cannot be read (or is missing).
 */
export function privateDirRefusal(dir: string): string | null {
  const st = lstatSync(dir)
  const mode = st.mode & 0o777
  if (!st.isDirectory()) return `${dir} is not a folder`
  if (st.uid !== currentUid()) return `${dir} is not this user's (uid ${st.uid})`
  return mode === 0o700 ? null : `${dir} has mode ${mode.toString(8)}, not 700`
}
