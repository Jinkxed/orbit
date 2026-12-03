import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../shared/errors'
import { isMissing } from './fsErrors'
import { DB_FILE } from './paths'
import { transaction } from './store/db'

/**
 * What `pnpm move-data-root` did: refused, moving nothing (`message` says why); found no old database, touching
 * nothing; or renamed the old root (its `entries`) to the new one, after setting aside an existing new root
 * (`setAside`, the folder it went to; only with `replace`). `rewritten` counts the database rows whose paths now name
 * the new root.
 */
export type DataRootMove =
  | { kind: 'refused'; message: string }
  | { kind: 'nothing' }
  | { kind: 'moved'; entries: string[]; setAside: string | null; rewritten: number }

export interface DataRootMoveOpts {
  /** Set an existing new root aside (never deleted) instead of refusing. */
  replace?: boolean
  /** Whether a process has any of the files open; throws when it cannot tell (lsofInUse). */
  inUse?: (files: string[]) => boolean
  /** renameSync; tests make it fail. */
  rename?: (from: string, to: string) => void
  /** The time the set-aside folder is named for. */
  now?: () => Date
}

/**
 * Moves Orbit's data from the old root (`from`, ~/Documents/orbit) to the new one (`to`), with Orbit quit, by renaming
 * the whole folder, then rewrites the database's paths that name the old root (one transaction). Refused, moving
 * nothing, while any process has either root's database or WAL open, or when the new root exists and `replace` is not
 * set; with `replace`, the existing new root is first set aside whole, beside it, as `replaced-data-<time>`. When a
 * rename or the rewrite throws, every step already taken is undone (the old root renamed back, the set-aside root
 * restored), each tried even when another fails, and the error is rethrown; when an undo fails too, a
 * DataRootUndoFailed says where each folder is instead.
 */
export function moveDataRoot(
  from: string,
  to: string,
  { replace = false, inUse = lsofInUse, rename = renameSync, now = () => new Date() }: DataRootMoveOpts = {},
): DataRootMove {
  const [oldDb, newDb] = [join(from, DB_FILE), join(to, DB_FILE)]
  try {
    if (inUse([oldDb, `${oldDb}-wal`, newDb, `${newDb}-wal`])) return { kind: 'refused', message: 'Orbit is running (it has its database open): quit Orbit first, then run this again.' }
  } catch (err) {
    return { kind: 'refused', message: errorMessage(err) }
  }
  // lstat, not existsSync: a folder macOS will not let this process read throws instead of reading as nothing there.
  if (!exists(oldDb)) return { kind: 'nothing' }

  const setAside = exists(to) ? join(dirname(to), `replaced-data-${now().toISOString().replace(/[:.]/g, '-')}`) : null
  if (setAside && !replace) {
    return {
      kind: 'refused',
      message: `${to} already exists, so nothing was moved from ${from}. Run again with --replace to set ${to} aside (kept, renamed beside it) and move ${from} in its place.`,
    }
  }
  const entries = readdirSync(from).sort()

  // Each step's undo, run in reverse when a later step fails; `stuck` says where things are when that undo fails.
  const undo: { run(): void; stuck: string }[] = []
  try {
    if (setAside) {
      rename(to, setAside)
      undo.push({ run: () => rename(setAside, to), stuck: `the data that was at ${to} is set aside at ${setAside}` })
    } else {
      mkdirSync(dirname(to), { recursive: true })
    }
    rename(from, to)
    undo.push({ run: () => rename(to, from), stuck: `the data from ${from} is at ${to}, and ${from} is missing` })
    return { kind: 'moved', entries, setAside, rewritten: rewriteDbFile(newDb, from, to) }
  } catch (err) {
    const failed: string[] = []
    for (const step of undo.reverse()) {
      try {
        step.run()
      } catch (undoErr) {
        failed.push(`${step.stuck} (${errorMessage(undoErr)})`)
      }
    }
    if (failed.length > 0) throw new DataRootUndoFailed(`${errorMessage(err)}; undoing it failed too, so ${failed.join('; ')}`)
    throw err
  }
}

/** A failed move whose undo failed too: its message says where each folder is now, to be put back by hand. */
export class DataRootUndoFailed extends Error {
  override name = 'DataRootUndoFailed'
}

/** lstat finds the entry, a dangling symlink included. */
function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (err) {
    if (isMissing(err)) return false
    throw err
  }
}

/** Columns that hold one absolute path: a goal's home folder, a run's or session's folder, a file, a snapshot. */
export const PATH_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ['goals', 'home_folder'],
  ['runs', 'folder'],
  ['external_sessions', 'folder'],
  ['todo_inputs', 'folder'],
  ['artifacts', 'path'],
  ['comparisons', 'snapshot_path'],
]

/** A JSON `"path"` key's value as it starts when it lies under `root`, as JSON.stringify writes it. */
const pathKeyUnder = (root: string): string => `"path":${JSON.stringify(`${root}/`).slice(0, -1)}`

/**
 * Rewrites the database's absolute paths under `from` to `to`: in an event's payload, only a `"path"` key's value (a
 * saved attachment's), never other text that names the old root (a shell command a tool ran stays as it ran); in each
 * path column, the root itself and the start of a path under it. Paths are matched with the trailing separator, so a
 * sibling folder that only starts like the old root is left alone. One transaction; idempotent. Returns the rows
 * changed; tables or columns this database does not have are skipped.
 */
export function rewriteDbPaths(db: DatabaseSync, from: string, to: string): number {
  const oldPrefix = `${from}/`
  const newPrefix = `${to}/`
  const has = (table: string, column: string): boolean =>
    (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).some((c) => c.name === column)
  return transaction(db, () => {
    let changed = 0
    if (has('events', 'payload')) {
      const [oldKey, newKey] = [pathKeyUnder(from), pathKeyUnder(to)]
      changed += Number(db.prepare('UPDATE events SET payload = replace(payload, ?, ?) WHERE instr(payload, ?) > 0').run(oldKey, newKey, oldKey).changes)
    }
    for (const [table, column] of PATH_COLUMNS) {
      if (!has(table, column)) continue
      // Only the leading root is replaced: the rest of the path is the folder's own name.
      const sql = `UPDATE ${table} SET ${column} = CASE WHEN ${column} = ? THEN ? ELSE ? || substr(${column}, ?) END WHERE ${column} = ? OR substr(${column}, 1, ?) = ?`
      changed += Number(db.prepare(sql).run(from, to, newPrefix, oldPrefix.length + 1, from, oldPrefix.length, oldPrefix).changes)
    }
    return changed
  })
}

/** rewriteDbPaths on a database file, opened only for this. */
export function rewriteDbFile(file: string, from: string, to: string): number {
  const db = new DatabaseSync(file)
  try {
    return rewriteDbPaths(db, from, to)
  } finally {
    db.close()
  }
}

/**
 * Whether a process has any of `files` open, by one lsof. lsof exits 1 when none has, or when a file is gone (still
 * listing the processes holding the rest). Throws when lsof is missing (this manual tool will not guess) or fails.
 */
export function lsofInUse(files: string[], run: typeof execFileSync = execFileSync): boolean {
  try {
    return String(run('/usr/sbin/lsof', ['-t', ...files], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim().length > 0
  } catch (err) {
    const e = err as { code?: unknown; status?: unknown; stdout?: unknown }
    if (e.code === 'ENOENT') throw new Error('lsof is required to check that Orbit is not running, and /usr/sbin/lsof was not found. Nothing was moved.')
    // Exit 1 also when one of the files is gone; the processes holding the others are still listed.
    if (e.status === 1) return String(e.stdout ?? '').trim().length > 0
    throw err
  }
}
