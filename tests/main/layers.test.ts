// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROVIDER_NAME } from '../../src/shared/providerNames'
import { PROVIDERS } from '../../src/shared/types'

const ROOT = join(__dirname, '..', '..')
const MAIN = join(ROOT, 'src', 'main')

/** Every TypeScript file under `dir`. */
const sources = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => join(dir, f))

/** Every file of src/main with its text, read once for all the rules below. */
const MAIN_FILES = sources(MAIN).map((path) => ({ file: relative(ROOT, path), code: readFileSync(path, 'utf8') }))

/** `code` without its comments and import statements, which describe things and name modules (`../shared/git`). */
const live = (code: string): string =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*import\b[\s\S]*?['"][^'"\n]*['"]/gm, '')
    .replace(/^\s*\/\/.*$/gm, '')

/** How often each file of src/main matches `pattern` in its live code, for the files that match at all. */
const counts = (pattern: RegExp, keep: (match: string) => boolean = () => true): Record<string, number> =>
  Object.fromEntries(
    MAIN_FILES.map(({ file, code }) => [file, (live(code).match(pattern) ?? []).filter(keep).length] as const).filter(([, n]) => n > 0),
  )

/**
 * The files of src/main allowed to name git as a string, and why. The runner (src/main/git/cli.ts) is the one place
 * Orbit starts git, so every start runs with its config; the others name it as something else.
 */
const NAMES_GIT: Record<string, string> = {
  'src/main/git/cli.ts': 'the runner',
  'src/main/protectedPaths.ts': 'a folder of ~/.config, not a program',
  'src/main/providers/codex/protocol/v2/PluginSource.ts': "a plugin source's type in Codex's generated protocol",
}
/** A string naming git as a program: `git`, or a path ending in /git. */
const GIT_STRING = /(['"`])(?:[^'"`\n]*\/)?git\1/
/** A process start whose program is a variable named for git (gitBin, GIT_PATH). */
const GIT_VARIABLE_START = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(\s*[\w.]*git\w*\s*,/i
/** Whether `code` names git as a program to start. */
const namesGit = (code: string): boolean => GIT_STRING.test(live(code)) || GIT_VARIABLE_START.test(live(code))

/**
 * The readers that load board rows from the database. One called without ids costs every run on the board (hundreds
 * of milliseconds at 20,000 runs, see `node --run bench:board`).
 */
const BOARD_READER = /\b(?:boardRows|runRows|outsideRows|listBoardRuns|listExternalSessions|boardRowsByRef)\b/g
/** The files that define those readers, which may use them freely. */
const DEFINES_BOARD_READERS = ['src/main/outside/file.ts', 'src/main/store/external.ts', 'src/main/store/runs.ts']
/**
 * Every other file of src/main that names a board reader: how many times, and why. Anything else that shows or counts
 * sessions reads the shared projection (src/main/boardProjection.ts), which is patched from the ids a change carries.
 * A new file or a higher count here is a decision to do that work: say what it costs per change, and why the
 * projection will not do.
 */
const READS_BOARD_ROWS: Record<string, [references: number, why: string]> = {
  'src/main/app.ts': [1, 'approved plugin cards need folders, costs and tickets missing from placement rows. One lazy read, then named patches.'],
  'src/main/boardProjection.ts': [7, 'the shared projection: one read at launch, then only the rows a change names'],
  'src/main/ipc.ts': [2, "the window's two lists, which pass the ids a named change carries"],
  'src/main/mobile/home.ts': [3, 'the iPhone: named runs, and a fresh read for a caller given no projection'],
}

/** A sessions or outside change event written with no ids, which makes every consumer reload its whole list. */
const CHANGE_EVENT = /\{\s*kind:\s*'(?:sessions|outside)'\s*(?:,[^{}]*)?\}/g
const namesNoRows = (event: string): boolean => !/\b(?:runIds|outsideIds|heartbeatIds)\b/.test(event)
/**
 * How many such events each file of src/main writes. Each has a comment where it is sent saying why its rows cannot
 * be known. A new one needs the same, and a higher count here: first look for the ids.
 */
const UNNAMED_CHANGES: Record<string, number> = {
  'src/main/app.ts': 3,
  'src/main/dot/wiring.ts': 4,
  'src/main/ipc.ts': 7,
  'src/main/sessions.ts': 1,
}

describe('layers', () => {
  it('only the listed files in main read board rows, each as often as listed, so a new consumer reads the shared projection', () => {
    const reading = counts(BOARD_READER)
    for (const file of DEFINES_BOARD_READERS) delete reading[file]
    expect(reading).toEqual(Object.fromEntries(Object.entries(READS_BOARD_ROWS).map(([file, [references]]) => [file, references])))
    // A reader imported under another name would be used unseen.
    const RENAMED = new RegExp(BOARD_READER.source + String.raw`\s+as\s+\w`)
    expect(MAIN_FILES.filter(({ code }) => RENAMED.test(code)).map(({ file }) => file)).toEqual([])
    // The check sees a call and a reader passed as a value, and passes over an import and a comment.
    const seen = (code: string) => (live(code).match(BOARD_READER) ?? []).length
    for (const code of ['boardRows(db, sources)', 'const read = runRows', 'outsideRows(db)', 'listBoardRuns(db, ids)', 'listExternalSessions(db)', 'boardRowsByRef(db)']) {
      expect(seen(code)).toBe(1)
    }
    expect(seen("import { boardRows } from './outside/file'")).toBe(0)
    expect(seen("import {\n  boardRows,\n  runRows,\n} from './outside/file'")).toBe(0)
    expect(seen('// boardRows(db) would read every run here')).toBe(0)
    expect(seen('board.read()')).toBe(0)
  })

  it('a change event with no ids is written only where listed, so a new send names its rows', () => {
    expect(counts(CHANGE_EVENT, namesNoRows)).toEqual(UNNAMED_CHANGES)
    const unnamed = (code: string) => (code.match(CHANGE_EVENT) ?? []).filter(namesNoRows).length
    expect(unnamed("broadcast({ kind: 'sessions' })")).toBe(1)
    expect(unnamed("const event: ChangeEvent = { kind: 'outside', pairedWithSessions: true }")).toBe(1)
    expect(unnamed("broadcast({ kind: 'sessions', runIds: [id] })")).toBe(0)
    expect(unnamed("broadcast({ kind: 'outside', outsideIds })")).toBe(0)
    expect(unnamed("type Hit = { kind: 'outside' | 'run' }")).toBe(0)
  })

  it('only the git runner in main names git as a program, so every git start Orbit makes runs with its config', () => {
    expect(MAIN_FILES.filter(({ code }) => namesGit(code)).map(({ file }) => file).sort()).toEqual(Object.keys(NAMES_GIT).sort())
    // The check sees a start by name, by path or through a variable, and passes over an import of a git module.
    for (const code of ["spawn('git', args)", 'execFile("/usr/bin/git", args)', 'const bin = `git`', 'spawn(gitBin, args)']) expect(namesGit(code)).toBe(true)
    expect(namesGit("import type { GitState } from '../../shared/git'")).toBe(false)
  })

  it('only src/main/git/push.ts reaches a remote, so every network call Orbit makes on its own has its checks', () => {
    const NETWORK = /(['"`])(?:push|fetch|pull|ls-remote|clone|remote-update)\1/
    expect(MAIN_FILES.filter(({ code }) => NETWORK.test(code)).map(({ file }) => file)).toEqual(['src/main/git/push.ts'])
  })

  it('main never imports from the renderer: what both need lives in src/shared', () => {
    expect(MAIN_FILES.filter(({ code }) => /from ['"][^'"]*\/renderer\//.test(code)).map(({ file }) => file)).toEqual([])
  })

  it('PROVIDER_NAME, shared by Settings and the dot updates, names every provider', () => {
    expect(Object.keys(PROVIDER_NAME).sort()).toEqual([...PROVIDERS].sort())
    expect(PROVIDER_NAME.codex).toBe('ChatGPT')
  })
})
