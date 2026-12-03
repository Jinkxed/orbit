// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DataRootUndoFailed, lsofInUse, moveDataRoot, PATH_COLUMNS, rewriteDbFile, rewriteDbPaths } from '../../src/main/dataRootMove'
import { approvalSocketPath, defaultOrbitHome, legacyOrbitHome } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { createStepAndRun } from '../../src/main/store/runs'

vi.setConfig({ testTimeout: 30_000 }) // the script case starts node and lsof, slow under a loaded parallel suite

let root: string
let from: string
let to: string

beforeEach(() => {
  // A space in the path, as in "Application Support".
  root = mkdtempSync(join(tmpdir(), 'orbit move-'))
  from = join(root, 'Documents', 'orbit')
  to = join(root, 'Library', 'Application Support', 'Orbit', 'Data')
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  delete process.env['ORBIT_HOME']
})

const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

/** Nothing holds either database, at a fixed time. */
const quit = { inUse: () => false, now: () => new Date('2026-12-02T10:11:12.345Z') }
/** Where an existing new root is set aside with `replace`: beside it. */
const setAsidePath = () => join(to, '..', 'replaced-data-2026-12-02T10-11-12-345Z')

/** A shell command a tool ran, recorded as it ran: it names the old root and must stay as it was. */
const command = () => `ls ${from}/attachments && cat ${from}/orbit.db`

/**
 * The old root as Chad's has it: a real Orbit database with an attachment saved under it (a `path` in an event), a tool
 * call whose command names the old root, attachments, hooks, an empty folder.
 */
function oldRoot(): string {
  mkdirSync(from, { recursive: true })
  const db = openDb(join(from, 'orbit.db'))
  const runId = createStepAndRun(db, { goalId: null, instruction: 'see', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root }).id
  const insert = db.prepare('INSERT INTO events (run_id, seq, type, payload, at) VALUES (?, ?, ?, ?, 0)')
  insert.run(runId, 1, 'message', JSON.stringify({ images: [{ path: `${from}/attachments/a.png`, mime: 'image/png' }] }))
  insert.run(runId, 2, 'tool.started', JSON.stringify({ name: 'Bash', summary: command(), paths: [`${from}/attachments`] }))
  db.close()
  write(join(from, 'attachments', 'a.png'), 'png')
  write(join(from, 'hooks', 'orbit-approval-forwarder.pl'), 'perl')
  mkdirSync(join(from, 'for-you'), { recursive: true })
  return runId
}
const OLD_ENTRIES = ['attachments', 'for-you', 'hooks', 'orbit.db']

/** A fresh, empty Orbit store in the new root. */
function emptyNewStore(): void {
  openDb(join(to, 'orbit.db')).close()
}

/**
 * The new root as a launch before the move leaves it: hooks, run with the approval socket left behind, signals, themes,
 * and a database with a goal in it. Returns the entries.
 */
async function launchedNewRoot(): Promise<string[]> {
  const db = openDb(join(to, 'orbit.db'))
  db.prepare("INSERT INTO goals (id, title, slug, home_folder, created_at, updated_at) VALUES ('g', 'Made after the update', 'g', '/x', 0, 0)").run()
  db.prepare("INSERT INTO settings (key, value) VALUES ('forYou.enabledAt', '1')").run()
  db.close()
  write(join(to, 'hooks', 'orbit-approval-forwarder.pl'), 'perl')
  write(join(to, 'signals', 'claude', 's.json'), '{}')
  mkdirSync(join(to, 'themes'), { recursive: true })
  // A real socket, made where its path fits macOS's limit, then moved into run/ as a quit Orbit leaves it.
  mkdirSync(join(to, 'run'))
  const short = join(mkdtempSync('/tmp/orbit-sock-'), 's.sock')
  const server = createServer()
  await new Promise<void>((r) => server.listen(short, r))
  renameSync(short, join(to, 'run', 'approvals.sock'))
  await new Promise((r) => server.close(r))
  rmSync(dirname(short), { recursive: true, force: true })
  return ['hooks', 'orbit.db', 'run', 'signals', 'themes']
}

/** The run's event payloads in the database at `dir`, by seq. */
function payloads(dir: string, runId: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dir, 'orbit.db'))
  try {
    return (db.prepare('SELECT payload FROM events WHERE run_id = ? ORDER BY seq').all(runId) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>)
  } finally {
    db.close()
  }
}

/** Both roots exactly as they were (`newRoot` null: no new root), nothing moved, nothing set aside. */
function untouched(newRoot: string[] | null, oldEntries = OLD_ENTRIES): void {
  expect(readdirSync(from).sort()).toEqual(oldEntries)
  expect(existsSync(to) ? readdirSync(to).sort() : null).toEqual(newRoot)
  expect(existsSync(setAsidePath())).toBe(false)
}

describe('the data root', () => {
  it('defaults to a Data folder in Orbit’s Application Support folder, which Electron fills with its own files', () => {
    expect(defaultOrbitHome('/Users/chad')).toBe('/Users/chad/Library/Application Support/Orbit/Data')
    expect(legacyOrbitHome('/Users/chad')).toBe('/Users/chad/Documents/orbit')
  })

  it('keeps the approval socket under macOS’s 104-byte limit for a typical home, and a long one', () => {
    for (const home of ['/Users/chadupton', '/Users/a-rather-long-user-name-here']) {
      process.env['ORBIT_HOME'] = defaultOrbitHome(home)
      const socket = approvalSocketPath()
      expect(socket).toBe(`${home}/Library/Application Support/Orbit/Data/run/approvals.sock`)
      expect(Buffer.byteLength(socket)).toBeLessThan(104)
    }
  })
})

describe('moveDataRoot', () => {
  it('renames the old root to the new one, its saved files’ paths rewritten and tool commands left as they ran', () => {
    const runId = oldRoot()
    expect(moveDataRoot(from, to, quit)).toEqual({ kind: 'moved', entries: OLD_ENTRIES, setAside: null, rewritten: 1 })
    expect(existsSync(from)).toBe(false)
    expect(readdirSync(to).sort()).toEqual(OLD_ENTRIES)
    expect(readFileSync(join(to, 'attachments', 'a.png'), 'utf8')).toBe('png')
    expect(readFileSync(join(to, 'hooks', 'orbit-approval-forwarder.pl'), 'utf8')).toBe('perl')
    const [message, tool] = payloads(to, runId)
    expect(message!['images']).toEqual([{ path: `${to}/attachments/a.png`, mime: 'image/png' }])
    expect(tool).toEqual({ name: 'Bash', summary: command(), paths: [`${from}/attachments`] })
  })

  it('refuses, moving nothing, while a process has the old or the new database or WAL open, even with replace', () => {
    oldRoot()
    emptyNewStore()
    for (const held of [join(from, 'orbit.db'), join(from, 'orbit.db-wal'), join(to, 'orbit.db'), join(to, 'orbit.db-wal')]) {
      const inUse = vi.fn((files: string[]) => files.includes(held))
      expect(moveDataRoot(from, to, { ...quit, replace: true, inUse })).toEqual({ kind: 'refused', message: expect.stringContaining('quit Orbit first') })
      expect(inUse).toHaveBeenCalledWith([join(from, 'orbit.db'), join(from, 'orbit.db-wal'), join(to, 'orbit.db'), join(to, 'orbit.db-wal')])
      untouched(['orbit.db'])
    }
  })

  it('refuses while a real process holds the new database open, with lsof checking it, and moves once it is closed', () => {
    oldRoot()
    emptyNewStore()
    const held = new DatabaseSync(join(to, 'orbit.db'))
    try {
      expect(moveDataRoot(from, to, { replace: true })).toEqual({ kind: 'refused', message: expect.stringContaining('quit Orbit first') })
      expect(readdirSync(from).sort()).toEqual(OLD_ENTRIES)
      expect(readdirSync(to)).toEqual(['orbit.db'])
    } finally {
      held.close()
    }
    expect(moveDataRoot(from, to, { replace: true })).toMatchObject({ kind: 'moved', setAside: expect.stringContaining('replaced-data-') })
  })

  it('refuses, saying lsof is required, when it cannot check (no lsof)', () => {
    oldRoot()
    const inUse = () => lsofInUse([], (() => {
      throw Object.assign(new Error('spawn /usr/sbin/lsof ENOENT'), { code: 'ENOENT' })
    }) as never)
    expect(moveDataRoot(from, to, { ...quit, inUse })).toEqual({ kind: 'refused', message: expect.stringContaining('lsof is required') })
    untouched(null)
  })

  it('has nothing to move without an old database, leaving a folder that is not an Orbit store alone', () => {
    expect(moveDataRoot(from, to, quit)).toEqual({ kind: 'nothing' })
    write(join(from, 'notes.md'), 'mine')
    expect(moveDataRoot(from, to, { ...quit, replace: true })).toEqual({ kind: 'nothing' })
    expect(readdirSync(from)).toEqual(['notes.md'])
    expect(existsSync(to)).toBe(false)
  })

  it('with nothing to move, leaves a new store that uses ~/Documents/orbit as a run folder untouched', () => {
    const db = openDb(join(to, 'orbit.db'))
    const run = createStepAndRun(db, { goalId: null, instruction: 'work', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: `${from}/scratch` })
    db.close()
    expect(moveDataRoot(from, to, { ...quit, replace: true })).toEqual({ kind: 'nothing' })
    expect(existsSync(setAsidePath())).toBe(false)
    const reopened = new DatabaseSync(join(to, 'orbit.db'))
    expect(reopened.prepare('SELECT folder FROM runs WHERE id = ?').get(run.id)).toEqual({ folder: `${from}/scratch` })
    reopened.close()
  })

  it('refuses, moving nothing, when the new root exists, naming both folders and --replace', async () => {
    oldRoot()
    const launched = await launchedNewRoot()
    const move = moveDataRoot(from, to, quit)
    expect(move).toEqual({ kind: 'refused', message: expect.stringContaining('--replace') })
    expect(move.kind === 'refused' && move.message).toContain(from)
    expect(move.kind === 'refused' && move.message).toContain(to)
    untouched(launched)
  })

  it('refuses for a new root that is only an empty folder, too', () => {
    oldRoot()
    mkdirSync(to, { recursive: true })
    expect(moveDataRoot(from, to, quit)).toMatchObject({ kind: 'refused' })
    untouched([])
  })

  it('with replace, sets the existing new root aside whole (never deleted, its data intact), then moves', async () => {
    const runId = oldRoot()
    const launched = await launchedNewRoot()
    expect(moveDataRoot(from, to, { ...quit, replace: true })).toEqual({ kind: 'moved', entries: OLD_ENTRIES, setAside: setAsidePath(), rewritten: 1 })
    expect(existsSync(from)).toBe(false)
    expect(readdirSync(to).sort()).toEqual(OLD_ENTRIES)
    expect(readdirSync(setAsidePath()).sort()).toEqual(launched)
    expect(lstatSync(join(setAsidePath(), 'run', 'approvals.sock')).isSocket()).toBe(true)
    const kept = new DatabaseSync(join(setAsidePath(), 'orbit.db'))
    expect(kept.prepare("SELECT title FROM goals WHERE id = 'g'").get()).toEqual({ title: 'Made after the update' })
    kept.close()
    expect(payloads(to, runId)[0]!['images']).toEqual([{ path: `${to}/attachments/a.png`, mime: 'image/png' }])
  })

  it('moves the old root back, and restores a set-aside new root, when the path rewrite throws', async () => {
    // An old orbit.db that is not a database: the renames succeed, the rewrite throws.
    write(join(from, 'orbit.db'), 'not a database')
    write(join(from, 'attachments', 'a.png'), 'png')
    expect(() => moveDataRoot(from, to, quit)).toThrow()
    untouched(null, ['attachments', 'orbit.db'])
    expect(readFileSync(join(from, 'orbit.db'), 'utf8')).toBe('not a database')

    const launched = await launchedNewRoot()
    expect(() => moveDataRoot(from, to, { ...quit, replace: true })).toThrow()
    untouched(launched, ['attachments', 'orbit.db'])
    expect(readFileSync(join(from, 'orbit.db'), 'utf8')).toBe('not a database')
  })

  it('moves back the set-aside new root when the rename of the old root fails; a rerun then moves it all', async () => {
    const runId = oldRoot()
    const launched = await launchedNewRoot()
    const rename = vi.fn((a: string, b: string) => {
      if (a === from) throw new Error('disk full')
      renameSync(a, b)
    })
    expect(() => moveDataRoot(from, to, { ...quit, replace: true, rename })).toThrow('disk full')
    untouched(launched)
    expect(payloads(from, runId)[0]!['images']).toEqual([{ path: `${from}/attachments/a.png`, mime: 'image/png' }])
    expect(moveDataRoot(from, to, { ...quit, replace: true })).toMatchObject({ kind: 'moved', setAside: setAsidePath(), rewritten: 1 })
    expect(payloads(to, runId)[0]!['images']).toEqual([{ path: `${to}/attachments/a.png`, mime: 'image/png' }])
  })

  it('runs every undo when one fails, and says where each folder is instead of claiming it was restored', async () => {
    oldRoot()
    await launchedNewRoot()
    // The rewrite fails (not a database at the new root), then the old root cannot be renamed back.
    writeFileSync(join(from, 'orbit.db'), 'not a database')
    const rename = vi.fn((a: string, b: string) => {
      if (a === to && b === from) throw new Error('EACCES: permission denied')
      renameSync(a, b)
    })
    let thrown: unknown
    try {
      moveDataRoot(from, to, { ...quit, replace: true, rename })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(DataRootUndoFailed)
    const message = (thrown as Error).message
    expect(message).toContain(`the data from ${from} is at ${to}, and ${from} is missing (EACCES: permission denied)`)
    // The set-aside undo still ran: renaming it onto the occupied new root failed, and the message says where it is.
    expect(rename.mock.calls.map(([a, b]) => [a, b])).toEqual([
      [to, setAsidePath()],
      [from, to],
      [to, from],
      [setAsidePath(), to],
    ])
    expect(message).toContain(`the data that was at ${to} is set aside at ${setAsidePath()}`)
    // Where it says: the old root's data at the new root, the launched one still set aside, the old root gone.
    expect(existsSync(from)).toBe(false)
    expect(readFileSync(join(to, 'orbit.db'), 'utf8')).toBe('not a database')
    expect(existsSync(join(setAsidePath(), 'orbit.db'))).toBe(true)
  })

  it('leaves nothing behind when the one rename of the whole folder fails', () => {
    oldRoot()
    const rename = vi.fn(() => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
    })
    expect(() => moveDataRoot(from, to, { ...quit, rename })).toThrow('EXDEV')
    untouched(null)
  })
})

describe('scripts/move-data-root.ts', () => {
  const SCRIPT = resolve(__dirname, '../../scripts/move-data-root.ts')
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', './scripts/ts-resolve.mjs', SCRIPT, ...args], {
      cwd: resolve(__dirname, '../..'),
      env: { ...process.env, HOME: root, ORBIT_HOME: '' },
      encoding: 'utf8',
    })

  it('moves ~/Documents/orbit into the default data root once, then has nothing to move', () => {
    oldRoot()
    const first = run()
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(first.stdout).toContain(`moved 4 entries from ${from} to ${to}`)
    expect(readdirSync(to).sort()).toEqual(OLD_ENTRIES)
    expect(existsSync(from)).toBe(false)
    const second = run()
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('nothing to move')
  })

  it('exits 1 with the reason when the data root exists, and with --replace sets it aside and moves, saying where it went', () => {
    oldRoot()
    emptyNewStore()
    const refused = run()
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain(`${to} already exists`)
    expect(refused.stderr).toContain('--replace')
    expect(readdirSync(from).sort()).toEqual(OLD_ENTRIES)
    expect(readdirSync(to)).toEqual(['orbit.db'])

    const replaced = run('--replace')
    expect(replaced.stderr).toBe('')
    expect(replaced.status).toBe(0)
    const setAside = readdirSync(dirname(to)).find((e) => e.startsWith('replaced-data-'))
    expect(setAside).toBeDefined()
    expect(replaced.stdout).toContain(`set aside the existing ${to} as ${join(dirname(to), setAside!)}`)
    expect(readdirSync(join(dirname(to), setAside!))).toEqual(['orbit.db'])
    expect(readdirSync(to).sort()).toEqual(OLD_ENTRIES)
  })
})

describe('rewriteDbPaths', () => {
  it('rewrites only "path" values under the old root in event payloads; a second run changes nothing', () => {
    const file = join(root, 'orbit.db')
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE events (run_id TEXT, seq INTEGER, type TEXT, payload TEXT, at INTEGER)')
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, 0)')
    const old = '/Users/chad/Documents/orbit'
    const next = '/Users/chad/Library/Application Support/Orbit/Data'
    insert.run('r', 1, 'user', JSON.stringify({ text: 'see', images: [{ path: `${old}/attachments/a.png` }, { path: `${old}/attachments/b.png` }] }))
    insert.run('r', 2, 'user', JSON.stringify({ text: 'a sibling that only starts like it', path: '/Users/chad/Documents/orbit-old/x.png' }))
    insert.run('r', 3, 'tool.started', JSON.stringify({ name: 'Bash', summary: `rm -rf ${old}/attachments/tmp`, paths: [`${old}/attachments`] }))
    insert.run('r', 4, 'text', null)
    db.close()
    expect(rewriteDbFile(file, old, next)).toBe(1)
    const reopened = new DatabaseSync(file)
    const rows = reopened.prepare('SELECT seq, payload FROM events ORDER BY seq').all() as { seq: number; payload: string | null }[]
    expect(JSON.parse(rows[0]!.payload!).images).toEqual([{ path: `${next}/attachments/a.png` }, { path: `${next}/attachments/b.png` }])
    expect(JSON.parse(rows[1]!.payload!).path).toBe('/Users/chad/Documents/orbit-old/x.png')
    expect(JSON.parse(rows[2]!.payload!)).toEqual({ name: 'Bash', summary: `rm -rf ${old}/attachments/tmp`, paths: [`${old}/attachments`] })
    expect(rows[3]!.payload).toBeNull()
    // Run again: nothing left to change.
    expect(rewriteDbPaths(reopened, old, next)).toBe(0)
    reopened.close()
  })

  it('changes nothing in a database with none of the tables', () => {
    const db = new DatabaseSync(':memory:')
    expect(rewriteDbPaths(db, '/a', '/b')).toBe(0)
    db.close()
  })

  it('covers only columns a real Orbit database has, so none is skipped unseen', () => {
    const db = openDb(join(root, 'schema.db'))
    for (const [table, column] of PATH_COLUMNS) {
      const columns = (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((c) => c.name)
      expect(columns, `${table}.${column}`).toContain(column)
    }
    db.close()
  })

  it('rewrites every path column of a real Orbit database: the root itself, paths under it, and nothing else', () => {
    const db = openDb(join(root, 'paths.db'))
    db.exec('PRAGMA foreign_keys = OFF')
    // One row per path column, under the old root.
    db.prepare("INSERT INTO goals (id, title, slug, home_folder, created_at, updated_at) VALUES ('g', 'G', 'g', ?, 0, 0)").run(`${from}/projects/g`)
    const inRoot = createStepAndRun(db, { goalId: null, instruction: 'a', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: `${from}/projects/vendor` })
    db.prepare("INSERT INTO external_sessions (id, provider, native_ref, folder, first_message, last_activity_at, created_at) VALUES ('x', 'claude', 'n', ?, 'hi', 0, 0)").run(`${from}/for-you`)
    db.prepare("INSERT INTO todo_inputs (id, provider, native_ref, turn_key, folder, final_text, queued_at) VALUES ('t', 'claude', 'n', 'k', ?, 'done', 0)").run(from)
    db.prepare("INSERT INTO artifacts (id, goal_id, path) VALUES ('a', 'g', ?)").run(`${from}/projects/g/out.md`)
    db.prepare(
      "INSERT INTO comparisons (id, step_id, goal_id, kind, target_kind, snapshot_path, packet, removed, request_id, created_at) VALUES ('c', 's', 'g', 'review', 'file', ?, '{}', '[]', 'q', 0)",
    ).run(`${from}/comparisons/c/snap.md`)
    // Others: a folder elsewhere, a sibling that only starts like the old root, a name repeating the old root further in.
    const elsewhere = createStepAndRun(db, { goalId: null, instruction: 'b', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: '/Users/chad/code/app' })
    const sibling = createStepAndRun(db, { goalId: null, instruction: 'c', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: `${from}-old` })
    const nested = createStepAndRun(db, { goalId: null, instruction: 'd', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: `${from}/projects/x${from}` })
    expect(rewriteDbPaths(db, from, to)).toBe(7)
    const value = (sql: string) => Object.values(db.prepare(sql).get() as Record<string, string>)[0]
    const folder = (id: string) => value(`SELECT folder FROM runs WHERE id = '${id}'`)
    expect(value("SELECT home_folder FROM goals WHERE id = 'g'")).toBe(`${to}/projects/g`)
    expect(folder(inRoot.id)).toBe(`${to}/projects/vendor`)
    expect(value("SELECT folder FROM external_sessions WHERE id = 'x'")).toBe(`${to}/for-you`)
    expect(value("SELECT folder FROM todo_inputs WHERE id = 't'")).toBe(to)
    expect(value("SELECT path FROM artifacts WHERE id = 'a'")).toBe(`${to}/projects/g/out.md`)
    expect(value("SELECT snapshot_path FROM comparisons WHERE id = 'c'")).toBe(`${to}/comparisons/c/snap.md`)
    expect(folder(elsewhere.id)).toBe('/Users/chad/code/app')
    expect(folder(sibling.id)).toBe(`${from}-old`)
    expect(folder(nested.id)).toBe(`${to}/projects/x${from}`)
    // Idempotent: a second rewrite finds nothing under the old root.
    expect(rewriteDbPaths(db, from, to)).toBe(0)
    db.close()
  })
})

describe('lsofInUse', () => {
  const fail = (props: Record<string, unknown>) => () => {
    throw Object.assign(new Error('lsof failed'), props)
  }

  it('is in use when lsof lists a process', () => {
    expect(lsofInUse(['/x/orbit.db'], (() => '4242\n') as never)).toBe(true)
  })

  it('is not in use when lsof finds none (exit 1, no output)', () => {
    expect(lsofInUse(['/x/orbit.db'], fail({ status: 1, stdout: '' }) as never)).toBe(false)
  })

  it('throws when lsof is missing or fails, instead of guessing', () => {
    expect(() => lsofInUse(['/x/orbit.db'], fail({ code: 'ENOENT' }) as never)).toThrow('lsof is required')
    expect(() => lsofInUse(['/x/orbit.db'], fail({ status: 2, stdout: '' }) as never)).toThrow('lsof failed')
  })

  it('finds a real open file', () => {
    const file = join(root, 'held.db')
    writeFileSync(file, 'x')
    const db = new DatabaseSync(file)
    try {
      // One lsof for both files: either one open counts.
      expect(lsofInUse([join(root, 'missing.db-wal'), file])).toBe(true)
    } finally {
      db.close()
    }
    expect(lsofInUse([file])).toBe(false)
  })
})
