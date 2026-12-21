import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** The folders git was started in, so a test can count how often each folder was listed (each listing starts git once). */
const gitStarts = vi.hoisted(() => [] as string[])
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  const spawn = ((...args: Parameters<typeof real.spawn>) => {
    const opts = args[2] as { cwd?: unknown } | undefined
    if (typeof opts?.cwd === 'string') gitStarts.push(opts.cwd)
    return real.spawn(...args)
  }) as typeof real.spawn
  return { ...real, spawn, default: { ...real, spawn } }
})

const { listFolderFiles, listSessionFiles } = await import('../../src/main/files')
import { git, tempRepo } from './git/repo'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Writes each file (folders made as needed) under `folder`. */
function write(folder: string, ...files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(folder, file)), { recursive: true })
    writeFileSync(join(folder, file), file)
  }
}

/** A repo (README committed) holding a tracked nested file, an untracked file, an ignored file and an ignored folder. */
async function repo(): Promise<string> {
  const { root, repo } = await tempRepo('orbit-files-')
  roots.push(root)
  write(repo, 'src/deep/tracked.ts', '.gitignore', 'src/untracked.ts', 'notes.md', 'build.log', 'dist/out.js', 'node_modules/pkg/index.js')
  writeFileSync(join(repo, '.gitignore'), '*.log\ndist/\nnode_modules/\n')
  await git(repo, 'add', '.gitignore', 'src/deep/tracked.ts')
  await git(repo, 'commit', '-q', '-m', 'files')
  return repo
}

/** A temp folder in no repository. */
function plain(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-files-plain-')))
  roots.push(root)
  return root
}

describe('listSessionFiles', () => {
  it('lists the main folder relative, then each extra as absolute paths, under one shared cap', async () => {
    const main = plain()
    const extra = plain()
    write(main, 'a.ts', 'b.ts')
    write(extra, 'c.ts', 'd.ts')
    expect(await listSessionFiles(main, [extra], 3)).toEqual({ files: ['a.ts', 'b.ts', join(extra, 'c.ts')], truncated: true, roots: [extra] })
    expect(await listSessionFiles(main, [extra], 4)).toEqual({ files: ['a.ts', 'b.ts', join(extra, 'c.ts'), join(extra, 'd.ts')], truncated: false, roots: [extra] })
  })

  it('leaves the extras nothing once the main folder fills the cap, and says so only when an extra had files left out', async () => {
    const main = plain()
    const extra = plain()
    const empty = plain()
    write(main, 'a.ts', 'b.ts')
    write(extra, 'c.ts')
    expect(await listSessionFiles(main, [extra], 2)).toEqual({ files: ['a.ts', 'b.ts'], truncated: true, roots: [extra] })
    // The main folder fits exactly and the extras hold nothing more: nothing was left out.
    expect(await listSessionFiles(main, [empty], 2)).toEqual({ files: ['a.ts', 'b.ts'], truncated: false, roots: [empty] })
    // A gone extra is still named once the cap is spent, and leaves nothing out.
    expect(await listSessionFiles(main, [join(main, 'gone')], 2)).toEqual({
      files: ['a.ts', 'b.ts'],
      truncated: false,
      roots: [join(main, 'gone')],
      gone: [join(main, 'gone')],
    })
  })

  it('an extra folder that cannot be read is named as unreadable, the main folder and the other extras still listed', async () => {
    const main = plain()
    const extra = plain()
    const locked = plain()
    write(main, 'a.ts')
    write(extra, 'c.ts')
    const inside = join(locked, 'inside')
    write(inside, 'x.ts')
    // Its parent refuses access, so its real path cannot be read (EACCES), as when macOS refuses a protected folder.
    chmodSync(locked, 0o000)
    try {
      expect(await listSessionFiles(main, [inside, extra])).toEqual({
        files: ['a.ts', join(extra, 'c.ts')],
        truncated: false,
        roots: [inside, extra],
        unreadable: [inside],
      })
    } finally {
      chmodSync(locked, 0o700)
    }
  })

  it('lists each extra folder once, however much of the cap the extras before it took', async () => {
    const main = plain()
    const first = plain()
    const second = plain()
    write(main, 'a.ts')
    write(first, 'b.ts', 'c.ts')
    write(second, 'd.ts', 'e.ts', 'f.ts')
    gitStarts.length = 0
    expect(await listSessionFiles(main, [first, second], 4)).toEqual({
      files: ['a.ts', join(first, 'b.ts'), join(first, 'c.ts'), join(second, 'd.ts')],
      truncated: true,
      roots: [first, second],
    })
    expect(gitStarts.filter((cwd) => cwd === second)).toHaveLength(1)
  })

  it('lists the extras alone with no main folder', async () => {
    const extra = plain()
    write(extra, 'c.ts')
    expect(await listSessionFiles(null, [extra])).toEqual({ files: [join(extra, 'c.ts')], truncated: false, roots: [extra] })
  })

  it('is the main folder alone with no extras', async () => {
    const main = plain()
    write(main, 'a.ts')
    expect(await listSessionFiles(main, [])).toEqual({ files: ['a.ts'], truncated: false })
  })

  it('a gone extra folder lists nothing and is named, the main folder and the other extras still listed', async () => {
    const main = plain()
    const extra = plain()
    write(main, 'a.ts')
    write(extra, 'c.ts')
    const gone = join(main, '..', 'orbit-gone-extra')
    const file = join(extra, 'c.ts')
    expect(await listSessionFiles(main, [gone, extra, file])).toEqual({
      files: ['a.ts', join(extra, 'c.ts')],
      truncated: false,
      roots: [gone, extra, file],
      gone: [gone, file],
    })
    // A gone main folder still throws: there is no session folder to list.
    await expect(listSessionFiles(join(main, 'gone'), [extra])).rejects.toThrow('is not there')
  })
})

describe('listFolderFiles in a git work tree', () => {
  it('lists tracked and untracked files, not ignored ones, sorted', async () => {
    expect(await listFolderFiles(await repo())).toEqual({
      files: ['.gitignore', 'README', 'notes.md', 'src/deep/tracked.ts', 'src/untracked.ts'],
      truncated: false,
    })
  })

  it('lists a subfolder of the repo relative to the subfolder, and only what is under it', async () => {
    expect(await listFolderFiles(join(await repo(), 'src'))).toEqual({ files: ['deep/tracked.ts', 'untracked.ts'], truncated: false })
  })

  it('stops at max with truncated, and an exact fit is not truncated', async () => {
    const folder = await repo()
    const cut = await listFolderFiles(folder, 3)
    expect(cut.truncated).toBe(true)
    expect(cut.files).toHaveLength(3)
    expect(cut.files).toEqual([...cut.files].sort())
    expect(await listFolderFiles(folder, 5)).toEqual({ files: ['.gitignore', 'README', 'notes.md', 'src/deep/tracked.ts', 'src/untracked.ts'], truncated: false })
  })

  it("never runs a command the repository's config names (core.fsmonitor)", async () => {
    const folder = await repo()
    const marker = join(folder, '..', 'fsmonitor-ran')
    await git(folder, 'config', 'core.fsmonitor', `touch ${marker}`)
    expect((await listFolderFiles(folder)).files).toContain('notes.md')
    expect(existsSync(marker)).toBe(false)
  })

  it('leaves out an untracked repository inside it, listed by git as a folder', async () => {
    const folder = await repo()
    const { root: innerRoot, repo: inner } = await tempRepo('orbit-files-inner-')
    roots.push(innerRoot)
    await git(folder, 'clone', '-q', inner, 'nested')
    const { files } = await listFolderFiles(folder)
    expect(files.some((f) => f.startsWith('nested'))).toBe(false)
    expect(files).toContain('notes.md')
  })

  it('walks a folder the outer repository ignores, where git lists nothing', async () => {
    const folder = await repo()
    write(folder, 'dist/a.js', 'dist/sub/b.js')
    expect(await listFolderFiles(join(folder, 'dist'))).toEqual({ files: ['a.js', 'out.js', 'sub/b.js'], truncated: false })
  })

  it('respects a successful empty listing: a folder the repository does not ignore, holding only ignored files, lists nothing', async () => {
    const folder = await repo()
    write(folder, 'logs/a.log', 'logs/b.log')
    expect(await listFolderFiles(join(folder, 'logs'))).toEqual({ files: [], truncated: false })
  })

  it('lists only what is on disk: not a tracked file deleted since, nor a submodule folder', async () => {
    const folder = await repo()
    rmSync(join(folder, 'src', 'deep', 'tracked.ts'))
    const { root: innerRoot, repo: inner } = await tempRepo('orbit-files-sub-')
    roots.push(innerRoot)
    await git(folder, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'vendor/lib')
    const { files } = await listFolderFiles(folder)
    expect(files).not.toContain('src/deep/tracked.ts')
    expect(files.some((f) => f.startsWith('vendor/lib'))).toBe(false)
    expect(files).toContain('.gitmodules')
  })

  it('walks inside a .git folder, where git lists nothing for a work tree', async () => {
    const folder = await repo()
    const { files } = await listFolderFiles(join(folder, '.git'))
    expect(files).toContain('HEAD')
    expect(files).toContain('config')
  })

  it('walks a repository git refuses for its owner (safe.directory), in any language', async () => {
    const folder = await repo()
    // No config of the machine's may trust it (a user's safe.directory=* would): an empty global config, no system one.
    const config = join(plain(), 'gitconfig')
    writeFileSync(config, '')
    const set = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', LANG: 'de_DE.UTF-8', GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }
    const before = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]))
    Object.assign(process.env, set)
    try {
      // The walk lists what git would not (the ignored build.log), so the listing came from it.
      expect((await listFolderFiles(folder)).files).toContain('build.log')
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('lists a link only to a file inside the folder, reached through no other link; never follows one out, in git or in a walk', async () => {
    const home = plain()
    write(home, 'Documents/secret.md', 'elsewhere/ok.md')
    const folder = await repo()
    const walked = plain()
    write(walked, 'notes.md', 'docs/guide.md')
    for (const at of [folder, walked]) {
      symlinkSync(join(home, 'Documents', 'secret.md'), join(at, 'into-documents'))
      symlinkSync(join(home, 'elsewhere', 'ok.md'), join(at, 'outside'))
      // A chain whose first hop stays inside: its next hop leaves for ~/Documents.
      symlinkSync(join(home, 'Documents', 'secret.md'), join(at, 'hop'))
      symlinkSync(join(at, 'hop'), join(at, 'chain'))
      // A link through a linked folder: the folder link points into ~/Documents.
      symlinkSync(join(home, 'Documents'), join(at, 'docs-link'))
      symlinkSync(join(at, 'docs-link', 'secret.md'), join(at, 'through'))
      symlinkSync('notes.md', join(at, 'alias'))
      const { files } = await listFolderFiles(at, undefined, { home })
      for (const left of ['into-documents', 'outside', 'hop', 'chain', 'through', 'docs-link']) expect(files).not.toContain(left)
      expect(files).toContain('alias')
    }
  })

  it("never reads through a tracked file's folder that became a link, nor a link whose `..` passes through one", async () => {
    const home = plain()
    write(home, 'Documents/deep/tracked.ts', 'Documents/notes.md')
    const folder = await repo()
    // src/deep is tracked; it is now a link into ~/Documents, which holds a file of the same name.
    rmSync(join(folder, 'src', 'deep'), { recursive: true })
    symlinkSync(join(home, 'Documents', 'deep'), join(folder, 'src', 'deep'))
    // Through the linked folder and back up with `..`: textually inside the folder, really ~/Documents/notes.md.
    write(folder, 'notes.md')
    symlinkSync('src/deep/../notes.md', join(folder, 'dotdot'))
    symlinkSync('src/../notes.md', join(folder, 'plain-dotdot'))
    const { files } = await listFolderFiles(folder, undefined, { home })
    expect(files).not.toContain('src/deep/tracked.ts')
    expect(files).not.toContain('dotdot')
    expect(files).toContain('plain-dotdot')
  })

  it('keeps a link to a file inside a project that is itself in a guarded folder', async () => {
    const home = plain()
    const project = join(home, 'Documents', 'project')
    write(project, 'notes.md')
    symlinkSync('notes.md', join(project, 'alias'))
    expect((await listFolderFiles(project, undefined, { home })).files).toEqual(['alias', 'notes.md'])
  })

  it('counts only files it keeps toward max: entries not on disk never fill the list', async () => {
    const folder = await repo()
    // Sorted first in git's output and gone from disk.
    write(folder, 'a1.ts', 'a2.ts', 'a3.ts')
    await git(folder, 'add', 'a1.ts', 'a2.ts', 'a3.ts')
    for (const f of ['a1.ts', 'a2.ts', 'a3.ts']) rmSync(join(folder, f))
    const listed = await listFolderFiles(folder, 2)
    expect(listed.files).toHaveLength(2)
    expect(listed.files.some((f) => f.startsWith('a'))).toBe(false)
    expect(listed.truncated).toBe(true)
  })

  it('compares the real paths: a link to the home folder walks it, skipping its guarded folders', async () => {
    const home = await repo()
    write(home, 'Documents/secret.pdf')
    const link = join(plain(), 'home-link')
    symlinkSync(home, link)
    expect((await listFolderFiles(link, undefined, { home })).files).not.toContain('Documents/secret.pdf')
  })

  it('walks, never asking git, in the home folder or one holding it (a dotfiles repository would read every guarded folder)', async () => {
    const home = await repo()
    write(home, 'Documents/secret.pdf')
    // git would list Documents/secret.pdf (untracked, not ignored); the walk skips the guarded folder.
    expect((await listFolderFiles(home, undefined, { home })).files).not.toContain('Documents/secret.pdf')
    expect((await listFolderFiles(dirname(home), undefined, { home })).files.some((f) => f.includes('Documents'))).toBe(false)
    // A folder inside home still reads through git.
    expect(await listFolderFiles(join(home, 'src'), undefined, { home })).toEqual({ files: ['deep/tracked.ts', 'untracked.ts'], truncated: false })
  })

  it('says why when git fails for a reason other than no work tree', async () => {
    const folder = await repo()
    writeFileSync(join(folder, '.git', 'index'), 'not an index')
    await expect(listFolderFiles(folder)).rejects.toThrow(/ls-files failed in [\s\S]*index/)
  })
})

describe('listFolderFiles outside git', () => {
  it('walks the folder, skipping node_modules, dot-folders, Finder files and symlinked folders', async () => {
    const folder = plain()
    write(folder, 'b.txt', 'a/z.md', 'a/b/c.ts', '.env', '.hidden/secret', '.git/config', 'node_modules/pkg/index.js', 'a/node_modules/x.js', '.DS_Store')
    symlinkSync(join(folder, 'a'), join(folder, 'linked-folder'))
    symlinkSync(join(folder, 'b.txt'), join(folder, 'linked-file'))
    symlinkSync(join(folder, 'gone'), join(folder, 'broken-link'))
    expect(await listFolderFiles(folder)).toEqual({ files: ['.env', 'a/b/c.ts', 'a/z.md', 'b.txt', 'linked-file'], truncated: false })
  })

  it("never enters the home folder's privacy-guarded folders, from the home folder or above it", async () => {
    const above = plain()
    const home = join(above, 'me')
    write(home, 'notes.txt', 'code/app.ts', 'Documents/secret.pdf', 'Desktop/shot.png', 'Downloads/x.zip', 'Library/Prefs/a.plist', 'Pictures/p.jpg', 'Movies/m.mov', 'Music/s.mp3')
    // A folder named like a guarded one but not in the home folder is walked.
    write(home, 'code/Documents/readme.md')
    expect(await listFolderFiles(home, undefined, { home })).toEqual({ files: ['code/Documents/readme.md', 'code/app.ts', 'notes.txt'], truncated: false })
    expect((await listFolderFiles(above, undefined, { home })).files).toEqual(['me/code/Documents/readme.md', 'me/code/app.ts', 'me/notes.txt'])
  })

  it('runs the git found on PATH, and walks when that git will not list the folder', async () => {
    const folder = plain()
    write(folder, 'one.ts', 'sub/two.ts')
    // A git outside the folder that says, as git does outside a repository, that it will not list it.
    const bin = plain()
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${join(bin, 'ran')}'\necho 'fatal: not a git repository' >&2\nexit 128\n`)
    chmodSync(join(bin, 'git'), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
    try {
      expect(await listFolderFiles(folder)).toEqual({ files: ['one.ts', 'sub/two.ts'], truncated: false })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(readFileSync(join(bin, 'ran'), 'utf8')).toMatch(/ ls-files /)
  })

  it('stops at max with truncated, and an exact fit is not truncated', async () => {
    const folder = plain()
    write(folder, 'a.ts', 'b.ts', 'c/d.ts', 'c/e.ts')
    expect(await listFolderFiles(folder, 3)).toEqual({ files: ['a.ts', 'b.ts', 'c/d.ts'], truncated: true })
    expect(await listFolderFiles(folder, 4)).toEqual({ files: ['a.ts', 'b.ts', 'c/d.ts', 'c/e.ts'], truncated: false })
  })
})

describe('listFolderFiles edge folders', () => {
  it('throws for a folder that is not there, or a file', async () => {
    const folder = plain()
    write(folder, 'file.txt')
    await expect(listFolderFiles(join(folder, 'missing'))).rejects.toThrow(`The folder ${join(folder, 'missing')} is not there`)
    await expect(listFolderFiles(join(folder, 'file.txt'))).rejects.toThrow('is not a folder')
  })
})
