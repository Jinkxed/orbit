// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { goneFolders, listableExtraFolders, systemFolder, usableExtraFolders, validateExtraFolders } from '../../src/main/extraFolders'
import { EXTRA_FOLDERS_MAX, sameFolders } from '../../src/shared/extraFolders'

let base: string
let home: string
let main: string
const dir = (...parts: string[]): string => {
  const path = join(base, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}
const ok = (folders: unknown, mainFolder: string | null = main) => validateExtraFolders(mainFolder, folders, { home })

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-extra-')))
  home = dir('home')
  vi.stubEnv('ORBIT_HOME', dir('home', 'orbit-data'))
  main = dir('home', 'work', 'main')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true })
})

describe('validateExtraFolders', () => {
  it('accepts two real folders and returns their real paths, in order', async () => {
    const a = dir('home', 'work', 'a')
    const b = dir('home', 'other', 'b')
    const link = join(base, 'link-to-b')
    symlinkSync(b, link)
    expect(await ok([a, link])).toEqual([a, b])
  })

  it('accepts an empty list, and no main folder (the Tasks list)', async () => {
    expect(await ok([])).toEqual([])
    const a = dir('home', 'work', 'a')
    expect(await ok([a], null)).toEqual([a])
  })

  it('drops a duplicate, including one written through a link', async () => {
    const a = dir('home', 'work', 'a')
    const link = join(base, 'link-to-a')
    symlinkSync(a, link)
    expect(await ok([a, a, link])).toEqual([a])
  })

  it('refuses the main folder, one inside it, and one holding it', async () => {
    const inside = dir('home', 'work', 'main', 'sub')
    await expect(ok([main])).rejects.toThrow(/main folder/)
    await expect(ok([inside])).rejects.toThrow(/main folder/)
    await expect(ok([join(base, 'home', 'work')])).rejects.toThrow(/main folder/)
  })

  it('refuses a folder inside another entry, and one holding another entry', async () => {
    const a = dir('home', 'work', 'a')
    const inner = dir('home', 'work', 'a', 'inner')
    await expect(ok([a, inner])).rejects.toThrow(/another extra folder/)
    await expect(ok([inner, a])).rejects.toThrow(/another extra folder/)
  })

  it('refuses a relative path and one starting with a dash', async () => {
    await expect(ok(['work/a'])).rejects.toThrow(/absolute/)
    await expect(ok(['-rf'])).rejects.toThrow(/dash/)
  })

  it("refuses a system folder and another user's home: top-level folders, a drive's root, /private's folders, a folder beside home", async () => {
    const other = dir('bob')
    await expect(ok([other])).rejects.toThrow(`Extra folder ${other} is a system folder or another user's, which a session cannot take`)
    await expect(ok(['/Library'])).rejects.toThrow("Extra folder /Library is a system folder or another user's, which a session cannot take")
    // Exercise the system-folder check even when TMPDIR puts the fixture home under /private/tmp.
    await expect(validateExtraFolders(null, ['/tmp'], { home: '/Users/me' })).rejects.toThrow(
      "Extra folder /private/tmp is a system folder or another user's, which a session cannot take",
    )
    // The Data volume's second spelling of /Users, which realpath keeps as given.
    await expect(ok(['/System/Volumes/Data/Users/Shared'])).rejects.toThrow(/is a system folder or another user's/)
    // A folder inside another user's, or inside a system folder, still goes.
    const inside = dir('bob', 'project')
    expect(await ok([inside])).toEqual([inside])
    // The @ menu leaves them out as Start would refuse them, and keeps what is inside.
    expect(await listableExtraFolders(main, [other, '/Library', inside], { home })).toEqual([inside])
  })

  it("systemFolder: the root's folders, all of /System, /private's folders and home's siblings; never a drive's root, what sits inside the others, or home itself", () => {
    const me = '/Users/me'
    for (const path of ['/Library', '/Applications', '/private', '/opt', '/Volumes', '/private/tmp', '/private/var', '/Users/bob', '/Users/Shared', '/System/Volumes/Data', '/System/Volumes/Data/Users/bob', '/System/Volumes/Data/Users/me/code']) {
      expect(systemFolder(path, me), path).toBe(true)
    }
    for (const path of ['/Users/me', '/Users/me/code', '/Users/bob/project', '/Volumes/Backup', '/Volumes/Backup/repo', '/private/var/folders/x', '/opt/homebrew/lib']) {
      expect(systemFolder(path, me), path).toBe(false)
    }
  })

  it('refuses the home folder, a folder above it, and the filesystem root as too broad', async () => {
    await expect(ok([home])).rejects.toThrow(/too broad/)
    await expect(ok([base])).rejects.toThrow(/too broad/)
    await expect(ok(['/'])).rejects.toThrow(/too broad/)
  })

  it('refuses a protected folder, and a link to one (resolved first)', async () => {
    await expect(ok([dir('home', 'orbit-data', 'hooks')])).rejects.toThrow(/protected/)
    const ssh = dir('home', '.ssh')
    await expect(ok([ssh])).rejects.toThrow(/protected/)
    const link = join(base, 'innocent')
    symlinkSync(ssh, link)
    await expect(ok([link])).rejects.toThrow(/protected/)
    await expect(ok([dir('home', 'other', 'a', '.git')])).rejects.toThrow(/protected/)
  })

  it('refuses ~/.claude and ~/.codex', async () => {
    await expect(ok([dir('home', '.claude')])).rejects.toThrow(/protected/)
    await expect(ok([dir('home', '.codex')])).rejects.toThrow(/protected/)
  })

  it("accepts an agent's worktree (repo/.claude/worktrees/x, ~/.codex/worktrees/<id>) and refuses the folders that hold them", async () => {
    const claudeTree = dir('home', 'github', 'repo', '.claude', 'worktrees', 'x')
    const codexTree = dir('home', '.codex', 'worktrees', 'abc123')
    expect(await ok([claudeTree, codexTree])).toEqual([claudeTree, codexTree])
    await expect(ok([join(base, 'home', 'github', 'repo', '.claude')])).rejects.toThrow(/protected/)
    await expect(ok([join(base, 'home', 'github', 'repo', '.claude', 'worktrees')])).rejects.toThrow(/protected/)
    // Inside a worktree, its own protected folders still are.
    await expect(ok([dir('home', 'github', 'repo', '.claude', 'worktrees', 'x', '.git')])).rejects.toThrow(/protected/)
    // git's own worktree records are never a checkout.
    await expect(ok([dir('home', 'github', 'repo', '.git', 'worktrees', 'y')])).rejects.toThrow(/protected/)
  })

  it('reads two spellings of one folder as one, and two folders the volume tells apart as two, on either kind of volume', async () => {
    const a = dir('home', 'work', 'a')
    const variant = a.replace('/work/', '/Work/')
    // The temp volume decides which kind this is: on a case-insensitive one the variant names the same folder.
    const insensitive = existsSync(variant)
    if (insensitive) {
      expect(await ok([a, variant])).toEqual([a])
      // Read back as the disk spells it, whichever spelling came first.
      expect(await ok([variant, a])).toEqual([a])
      await expect(ok([main.replace('/work/', '/WORK/')])).rejects.toThrow(/main folder/)
      dir('home', 'work', 'a', 'inner')
      await expect(ok([a, join(variant, 'inner')])).rejects.toThrow(/another extra folder/)
    } else {
      mkdirSync(variant, { recursive: true })
      expect(await ok([a, variant])).toEqual([a, variant])
      const other = dir('home', 'Work', 'main')
      expect(await ok([other])).toEqual([other])
    }
  })

  it('refuses a missing folder with the gone copy, and a file', async () => {
    await expect(ok([join(home, 'nope')])).rejects.toThrow('Extra folder ~/nope is gone: remove it to send')
    const file = join(home, 'file.txt')
    writeFileSync(file, 'x')
    await expect(ok([file])).rejects.toThrow(/not a folder/)
  })

  it('refuses a ninth folder', async () => {
    const nine = Array.from({ length: EXTRA_FOLDERS_MAX + 1 }, (_, i) => dir('home', 'many', `f${i}`))
    expect(await ok(nine.slice(0, EXTRA_FOLDERS_MAX))).toHaveLength(EXTRA_FOLDERS_MAX)
    await expect(ok(nine)).rejects.toThrow(/at most 8/)
  })

  it('refuses a folder it cannot read as unreadable, never as gone', async () => {
    const locked = dir('home', 'locked')
    const inside = dir('home', 'locked', 'notes')
    chmodSync(locked, 0o000)
    try {
      const refused = ok([inside])
      await expect(refused).rejects.toThrow('Orbit could not read extra folder ~/locked/notes: give Orbit access to it in System Settings, or remove it')
    } finally {
      chmodSync(locked, 0o700)
    }
  })

  it('judges overlap against no folder for a run that names none, never the process folder', async () => {
    // process.cwd() is a real folder: read as the main folder, it would overlap itself.
    const cwd = realpathSync(process.cwd())
    expect(await validateExtraFolders('', [cwd], { home })).toEqual([cwd])
  })

  it('refuses a path holding a line break or a null character before reading it', async () => {
    const odd = dir('home', 'odd\nname')
    await expect(ok([odd])).rejects.toThrow("An extra folder's path cannot hold a line break: choose another folder")
    await expect(ok([join(home, 'a\0b')])).rejects.toThrow('line break')
    await expect(ok([join(home, 'a\rb')])).rejects.toThrow('line break')
  })

  it('refuses the line break in the real path of a folder reached through a link without one', async () => {
    const odd = dir('home', 'odd\nname')
    const link = join(home, 'plain')
    symlinkSync(odd, link)
    await expect(ok([link])).rejects.toThrow("An extra folder's path cannot hold a line break: choose another folder")
  })

  it('counts folders, not the spellings that name them: more than 8 folders is refused, 8 named 9 ways is not', async () => {
    const folders = Array.from({ length: EXTRA_FOLDERS_MAX + 1 }, (_, i) => dir('home', 'work', `f${i}`))
    await expect(ok(folders)).rejects.toThrow(/at most 8/)
    const eight = folders.slice(0, EXTRA_FOLDERS_MAX)
    const alias = join(home, 'alias-of-f0')
    symlinkSync(eight[0]!, alias)
    expect(await ok([...eight, alias])).toEqual(eight)
    // The same folder named twice counts once.
    const a = dir('home', 'work', 'a')
    expect(await ok(Array.from({ length: EXTRA_FOLDERS_MAX + 1 }, () => a))).toEqual([a])
  })

  it('refuses a list of more than 64 spellings before reading any of them', async () => {
    const gone = Array.from({ length: 65 }, (_, i) => join(home, `gone-${i}`))
    await expect(ok(gone)).rejects.toThrow(/at most 8/)
  })

  describe('replacing a saved list', () => {
    it('keeps saved folders that are gone when others are taken out', async () => {
      const a = dir('home', 'work', 'a')
      const b = dir('home', 'work', 'b')
      const c = dir('home', 'work', 'c')
      rmSync(a, { recursive: true })
      rmSync(b, { recursive: true })
      expect(await validateExtraFolders(main, [a], { home, saved: [a, b, c] })).toEqual([a])
      expect(await validateExtraFolders(main, [a, b], { home, saved: [a, b, c] })).toEqual([a, b])
    })

    it('checks a folder added in full, against the saved folders it keeps wherever they sit', async () => {
      const a = dir('home', 'work', 'a')
      const gone = join(home, 'work', 'gone')
      const added = dir('home', 'work', 'added')
      expect(await validateExtraFolders(main, [gone, added], { home, saved: [gone] })).toEqual([gone, added])
      await expect(validateExtraFolders(main, [join(home, 'nope'), gone], { home, saved: [gone] })).rejects.toThrow('Extra folder ~/nope is gone')
      const inner = dir('home', 'work', 'a', 'inner')
      await expect(validateExtraFolders(main, [inner, a], { home, saved: [a] })).rejects.toThrow(/another extra folder/)
      await expect(validateExtraFolders(main, [a, inner], { home, saved: [a] })).rejects.toThrow(/another extra folder/)
      await expect(validateExtraFolders(main, [main], { home, saved: [a] })).rejects.toThrow(/main folder/)
    })
  })

  it('refuses a value that is not a list of strings', async () => {
    await expect(ok('~/a')).rejects.toThrow(/list/)
    await expect(ok([1])).rejects.toThrow(/list/)
  })
})

describe('listableExtraFolders', () => {
  it('leaves out what Start would refuse, keeps gone and unlisted ones as given, and refuses a bad list before reading', async () => {
    const list = (folders: unknown) => listableExtraFolders(main, folders, { home })
    const a = dir('home', 'work', 'a')
    const gone = join(home, 'gone')
    const inMain = dir('home', 'work', 'main', 'sub')
    const ssh = dir('home', '.ssh')
    const odd = join(home, 'plain')
    symlinkSync(dir('home', 'odd\nname'), odd)
    expect(await list([a, gone, inMain, '/', home, ssh, odd])).toEqual([a, gone])
    await expect(list(Array.from({ length: EXTRA_FOLDERS_MAX + 1 }, (_, i) => join(home, `f${i}`)))).rejects.toThrow(/at most 8/)
    await expect(list(Array.from({ length: 65 }, () => a))).rejects.toThrow(/at most 8/)
    // Eight folders named nine ways are eight, each listed once, by the first spelling that names it.
    const eight = Array.from({ length: EXTRA_FOLDERS_MAX }, (_, i) => dir('home', 'many', `f${i}`))
    const alias = join(home, 'alias')
    symlinkSync(eight[0]!, alias)
    expect(await list([...eight, alias])).toEqual(eight)
    expect(await list([alias, ...eight])).toEqual([alias, ...eight.slice(1)])
    expect(await list([gone, gone])).toEqual([gone])
    await expect(list(['relative'])).rejects.toThrow(/absolute/)
  })
})

describe('usableExtraFolders', () => {
  it('keeps the entries that pass the check now, each against those before it, in order, as real paths', async () => {
    const a = dir('home', 'work', 'a')
    const b = dir('home', 'work', 'b')
    const gone = join(home, 'work', 'gone')
    const ssh = dir('home', '.ssh')
    const inA = dir('home', 'work', 'a', 'inner')
    const link = join(home, 'link-to-b')
    symlinkSync(b, link)
    expect(await usableExtraFolders(main, [a, gone, ssh, inA, main, link, b], { home })).toEqual([a, b])
    expect(await usableExtraFolders(main, [], { home })).toEqual([])
    expect(await usableExtraFolders(null, [a], { home })).toEqual([a])
  })
})

describe('goneFolders', () => {
  it('names the folders with nothing there or a file in their place, in order, and none that is still a folder', async () => {
    const kept = dir('home', 'kept')
    const file = join(base, 'home', 'was-a-folder')
    writeFileSync(file, '')
    const missing = join(base, 'home', 'removed')
    expect(await goneFolders([missing, kept, file])).toEqual([missing, file])
    expect(await goneFolders([kept])).toEqual([])
  })

  it('names no folder it cannot read to tell, nor a relative path; a value that is not a list is refused', async () => {
    const locked = dir('home', 'locked')
    const inside = dir('home', 'locked', 'notes')
    chmodSync(locked, 0o000)
    try {
      expect(await goneFolders([inside])).toEqual([])
    } finally {
      chmodSync(locked, 0o700)
    }
    await expect(goneFolders('/a')).rejects.toThrow(/list/)
    expect(await goneFolders(['relative/gone'])).toEqual([])
  })
})

describe('sameFolders', () => {
  it('ignores order and compares contents', () => {
    expect(sameFolders(['/a', '/b'], ['/b', '/a'])).toBe(true)
    expect(sameFolders([], [])).toBe(true)
    expect(sameFolders(['/a'], ['/a', '/b'])).toBe(false)
    expect(sameFolders(['/a', '/b'], ['/a', '/c'])).toBe(false)
  })

  it('reads a repeat in either list as a different list', () => {
    expect(sameFolders(['/a', '/a'], ['/a', '/b'])).toBe(false)
    expect(sameFolders(['/a', '/b'], ['/a', '/a'])).toBe(false)
  })
})
