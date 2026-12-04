import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { oneDiscoveryPerAction } from '../../../src/main/skills/discover'
import { injectionDir, refreshInjection } from '../../../src/main/skills/inject'

/** No built-ins: every foreign skill is injected. */
const none = (): string[] => []

let root: string
let home: string
let work: string
const prevHome = process.env['ORBIT_HOME']

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-inject-')))
  home = join(root, 'home')
  work = join(root, 'work')
  mkdirSync(home)
  mkdirSync(work)
  process.env['ORBIT_HOME'] = join(root, 'orbit')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  if (prevHome === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = prevHome
  execFileSync('chmod', ['-R', 'u+w', root])
  rmSync(root, { recursive: true, force: true })
})

/** A skill in a folder only claude reads (so codex and gemini get it injected); returns its directory. */
function claudeSkill(name: string, body = 'body', extra: Record<string, string> = {}): string {
  const dir = join(home, '.claude/skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}`)
  for (const [rel, text] of Object.entries(extra)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}
/** A skill in a folder only codex reads (so claude gets it injected). */
function codexSkill(name: string): string {
  const dir = join(home, '.agents/skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\nx`)
  return dir
}

describe('refreshInjection', () => {
  it('refreshes once per provider and folder within a user action, and afresh after it', async () => {
    codexSkill('alpha')
    let later!: () => Promise<{ skills: { name: string }[] }>
    await oneDiscoveryPerAction(async () => {
      const first = await refreshInjection('claude', work, home, none)
      codexSkill('beta')
      // Within the action: the same refresh, the skill made meanwhile not linked yet.
      expect(await refreshInjection('claude', work, home, none)).toBe(first)
      expect(first.skills.map((s) => s.name)).toEqual(['alpha'])
      // Another provider's folder is its own refresh, sharing the same discovery.
      expect((await refreshInjection('codex', work, home, none)).skills).toEqual([])
      later = () => refreshInjection('claude', work, home, none)
    })
    expect((await later()).skills.map((s) => s.name)).toEqual(['alpha', 'beta'])
  })

  it('within one user action, a refresh with other built-ins is its own, never the first one served again (M5)', async () => {
    codexSkill('alpha')
    codexSkill('compact')
    await oneDiscoveryPerAction(async () => {
      expect((await refreshInjection('claude', work, home, none)).skills.map((s) => s.name)).toEqual(['alpha', 'compact'])
      // Built-ins learned meanwhile (a live list saved in the same action): the one named like a built-in is left out.
      expect((await refreshInjection('claude', work, home, () => ['compact'])).skills.map((s) => s.name)).toEqual(['alpha'])
    })
  })

  it('keys the memo on the built-ins as a case-folded set, and reads them when the folder\'s turn comes (N5)', async () => {
    codexSkill('alpha')
    codexSkill('compact')
    await oneDiscoveryPerAction(async () => {
      const first = await refreshInjection('claude', work, home, () => ['Compact', 'review'])
      expect(await refreshInjection('claude', work, home, () => ['review', 'compact', 'COMPACT'])).toBe(first)
      expect(first.skills.map((s) => s.name)).toEqual(['alpha'])
    })
    // Learned after the call, before its turn: the refresh uses them as they are then.
    let names: string[] = []
    const queued = refreshInjection('claude', work, home, () => names)
    names = ['compact']
    expect((await queued).skills.map((s) => s.name)).toEqual(['alpha'])
  })

  it('claude gets symlinks under .claude/skills', async () => {
    const src = codexSkill('alpha')
    const { dir, skills } = await refreshInjection('claude', work, home, none)
    const link = join(dir, '.claude/skills/alpha')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await realpath(link)).toBe(await realpath(src))
    expect(skills.map((s) => s.name)).toEqual(['alpha'])
  })

  it('codex gets symlinks at the root', async () => {
    const src = claudeSkill('beta')
    const { dir } = await refreshInjection('codex', work, home, none)
    const link = join(dir, 'beta')
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await realpath(link)).toBe(await realpath(src))
  })

  it('gemini gets read-only real copies', async () => {
    claudeSkill('gamma', 'hello', { 'sub/ref.md': 'ref' })
    const { dir } = await refreshInjection('gemini', work, home, none)
    const copy = join(dir, '.agents/skills/gamma')
    expect((await lstat(copy)).isSymbolicLink()).toBe(false)
    expect((await lstat(copy)).isDirectory()).toBe(true)
    expect(await readFile(join(copy, 'SKILL.md'), 'utf8')).toContain('hello')
    expect(await readFile(join(copy, 'sub/ref.md'), 'utf8')).toBe('ref')
    await expect(writeFile(join(copy, 'SKILL.md'), 'x')).rejects.toMatchObject({ code: 'EACCES' })
    expect((await stat(join(copy, 'SKILL.md'))).mode & 0o777).toBe(0o444)
    expect((await stat(copy)).mode & 0o777).toBe(0o555)
  })

  it('refresh adds new and removes stale skills', async () => {
    const a = codexSkill('one')
    codexSkill('two')
    const { dir } = await refreshInjection('claude', work, home, none)
    expect((await readdir(join(dir, '.claude/skills'))).sort()).toEqual(['one', 'two'])
    rmSync(a, { recursive: true })
    codexSkill('three')
    await refreshInjection('claude', work, home, none)
    expect((await readdir(join(dir, '.claude/skills'))).sort()).toEqual(['three', 'two'])
  })

  it('gemini refresh removes a stale skill and its read-only tree', async () => {
    const a = claudeSkill('gone')
    const { dir } = await refreshInjection('gemini', work, home, none)
    rmSync(a, { recursive: true })
    await refreshInjection('gemini', work, home, none)
    expect(await readdir(join(dir, '.agents/skills'))).toEqual([])
  })

  it('re-clones only changed gemini skills', async () => {
    claudeSkill('keep')
    const edit = claudeSkill('edit', 'v1')
    const { dir } = await refreshInjection('gemini', work, home, none)
    const ino = async (n: string) => (await stat(join(dir, '.agents/skills', n, 'SKILL.md'))).ino
    const [keepIno, editIno] = [await ino('keep'), await ino('edit')]
    await refreshInjection('gemini', work, home, none)
    expect(await ino('keep')).toBe(keepIno)
    expect(await ino('edit')).toBe(editIno)
    writeFileSync(join(edit, 'SKILL.md'), '---\nname: edit\ndescription: d\n---\nv2-longer')
    utimesSync(join(edit, 'SKILL.md'), new Date(), new Date(Date.now() + 5000))
    await refreshInjection('gemini', work, home, none)
    expect(await readFile(join(dir, '.agents/skills/edit/SKILL.md'), 'utf8')).toContain('v2-longer')
    expect(await ino('keep')).toBe(keepIno)
  })

  it('leaves the gemini manifest alone when nothing changed, and rewrites it when a skill did', async () => {
    const edit = claudeSkill('edit', 'v1')
    const { dir } = await refreshInjection('gemini', work, home, none)
    const manifest = join(dir, '.orbit-manifest.json')
    const first = await stat(manifest)
    await refreshInjection('gemini', work, home, none)
    expect((await stat(manifest)).ino).toBe(first.ino)
    writeFileSync(join(edit, 'SKILL.md'), '---\nname: edit\ndescription: d\n---\nv2-longer')
    await refreshInjection('gemini', work, home, none)
    expect((await stat(manifest)).ino).not.toBe(first.ino)
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toHaveProperty('edit')
  })

  it('clones many gemini skills, several at once, into one manifest in a stable order', async () => {
    const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7']
    for (const n of names) claudeSkill(n, n, { 'ref/a.md': `${n}-ref` })
    const { dir } = await refreshInjection('gemini', work, home, none)
    for (const n of names) expect(await readFile(join(dir, '.agents/skills', n, 'ref/a.md'), 'utf8')).toBe(`${n}-ref`)
    const manifest = join(dir, '.orbit-manifest.json')
    expect(Object.keys(JSON.parse(await readFile(manifest, 'utf8')))).toEqual(names)
    const first = (await stat(manifest)).ino
    await refreshInjection('gemini', work, home, none)
    expect((await stat(manifest)).ino).toBe(first)
  })

  it('concurrent refreshes of one folder end with the current set', async () => {
    claudeSkill('c1')
    claudeSkill('c2')
    const results = await Promise.all(
      (['gemini', 'gemini', 'gemini', 'gemini', 'gemini'] as const).map((p) => refreshInjection(p, work, home, none)),
    )
    expect(new Set(results.map((r) => r.dir)).size).toBe(1)
    expect((await readdir(join(results[0]!.dir, '.agents/skills'))).sort()).toEqual(['c1', 'c2'])
    const codex = await Promise.all([1, 2, 3, 4, 5].map(() => refreshInjection('codex', work, home, none)))
    expect((await readdir(codex[0]!.dir)).sort()).toEqual(['c1', 'c2'])
  })

  it('names that differ only in case get one link and do not break the folder (S1)', async () => {
    const upper = join(home, '.agents/skills', 'Commit')
    mkdirSync(upper, { recursive: true })
    writeFileSync(join(upper, 'SKILL.md'), '---\nname: Commit\n---\nx')
    const lower = join(home, '.codex/skills', 'commit')
    mkdirSync(lower, { recursive: true })
    writeFileSync(join(lower, 'SKILL.md'), '---\nname: commit\n---\nx')
    codexSkill('other')
    const { dir, skills } = await refreshInjection('claude', work, home, none)
    expect(skills.map((s) => s.name).sort()).toEqual(['Commit', 'other'])
    expect((await readdir(join(dir, '.claude/skills'))).sort()).toEqual(['Commit', 'other'])
  })

  it('clones at most 200 skills for Antigravity, and says so (S2)', async () => {
    for (let i = 0; i < 205; i++) claudeSkill(`c${String(i).padStart(3, '0')}`)
    const { dir } = await refreshInjection('gemini', work, home, none)
    expect(await readdir(join(dir, '.agents/skills'))).toHaveLength(200)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('200 skills'))
  }, 30_000)

  it('returns only the skills actually linked, so a link repaired later changes the set (R10)', async () => {
    codexSkill('alpha')
    const first = await refreshInjection('claude', work, home, none)
    expect(first.skills.map((s) => s.name)).toEqual(['alpha'])
    // A new skill whose link cannot be made (the folder will not take it) is not in the set.
    codexSkill('beta')
    const links = join(first.dir, '.claude/skills')
    chmodSync(links, 0o555)
    const broken = await refreshInjection('claude', work, home, none)
    expect(broken.skills.map((s) => s.name)).toEqual(['alpha'])
    // Repaired: the next refresh links it, and says so.
    chmodSync(links, 0o755)
    const repaired = await refreshInjection('claude', work, home, none)
    expect(repaired.skills.map((s) => s.name).sort()).toEqual(['alpha', 'beta'])
    expect((await readdir(links)).sort()).toEqual(['alpha', 'beta'])
  })

  it('returns only the skills actually cloned for Antigravity, past its caps and failures (R10, R11)', async () => {
    for (let i = 0; i < 202; i++) claudeSkill(`c${String(i).padStart(3, '0')}`)
    const bad = join(home, '.claude/skills/c000')
    writeFileSync(join(bad, 'z.md'), 'z')
    chmodSync(join(bad, 'z.md'), 0o000)
    const { skills } = await refreshInjection('gemini', work, home, none)
    // c000 failed, c200 and c201 are past the 200-skill cap.
    expect(skills).toHaveLength(199)
    expect(skills.map((s) => s.name)).not.toContain('c000')
    expect(skills.map((s) => s.name)).not.toContain('c200')
  }, 30_000)

  it('writes only under ORBIT_HOME/skills', async () => {
    claudeSkill('only')
    const { dir } = await refreshInjection('codex', work, home, none)
    expect(dir.startsWith(join(root, 'orbit', 'skills', 'codex') + '/')).toBe(true)
    expect(await readdir(work)).toEqual([])
  })
})

describe('gemini clones of untrusted skills', () => {
  const geminiSkills = async () => join((await refreshInjection('gemini', work, home, none)).dir, '.agents/skills')

  it('does not clone a symlink to a file outside the skill', async () => {
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'private key')
    const dir = claudeSkill('leaky')
    symlinkSync(secret, join(dir, 'secrets.txt'))
    const base = await geminiSkills()
    expect(await readdir(join(base, 'leaky'))).toEqual(['SKILL.md'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('leaky'))
  })

  it('does not clone a symlinked directory outside the skill', async () => {
    mkdirSync(join(root, 'ssh'))
    writeFileSync(join(root, 'ssh', 'id'), 'key')
    const dir = claudeSkill('leaky2')
    symlinkSync(join(root, 'ssh'), join(dir, 'secrets'))
    expect(await readdir(join(await geminiSkills(), 'leaky2'))).toEqual(['SKILL.md'])
  })

  it('leaves out a skill whose SKILL.md is not cloned (a symlink out of its folder): Antigravity is never offered it (F10)', async () => {
    const outside = join(root, 'elsewhere.md')
    writeFileSync(outside, '---\nname: outlink\ndescription: d\n---\nbody')
    const dir = join(home, '.claude/skills/outlink')
    mkdirSync(dir, { recursive: true })
    symlinkSync(outside, join(dir, 'SKILL.md'))
    writeFileSync(join(dir, 'notes.md'), 'notes')
    claudeSkill('fine')
    const { dir: injected, skills } = await refreshInjection('gemini', work, home, none)
    expect(skills.map((s) => s.name)).toEqual(['fine'])
    expect(await readdir(join(injected, '.agents/skills'))).toEqual(['fine'])
  })

  it('clones a symlink to a file inside the skill as a regular file', async () => {
    const dir = claudeSkill('inner', 'b', { 'real.md': 'content' })
    symlinkSync(join(dir, 'real.md'), join(dir, 'alias.md'))
    const base = await geminiSkills()
    expect((await lstat(join(base, 'inner/alias.md'))).isFile()).toBe(true)
    expect(await readFile(join(base, 'inner/alias.md'), 'utf8')).toBe('content')
  })

  it('terminates on a directory symlink cycle', async () => {
    const dir = claudeSkill('loop', 'b', { 'sub/f.md': 'f' })
    symlinkSync(dir, join(dir, 'sub/back'))
    const base = await geminiSkills()
    expect((await readdir(join(base, 'loop'))).sort()).toEqual(['SKILL.md', 'sub'])
    expect((await readdir(join(base, 'loop/sub'))).sort()).toEqual(['back', 'f.md'])
    expect(await readdir(join(base, 'loop/sub/back'))).toEqual([])
  })

  it('walks each real directory once however many aliases point at it', async () => {
    const dir = claudeSkill('alias')
    let level = join(dir, 'd0')
    mkdirSync(level)
    for (let i = 1; i <= 8; i++) {
      for (let k = 0; k < 4; k++) symlinkSync(level, join(level, `a${k}`))
      level = join(level, 'next')
      mkdirSync(level)
    }
    writeFileSync(join(level, 'leaf.md'), 'leaf')
    const started = Date.now()
    const base = await geminiSkills()
    expect(Date.now() - started).toBeLessThan(2000)
    expect(await readFile(join(base, 'alias/d0/next/next/next/next/next/next/next/next/leaf.md'), 'utf8')).toBe('leaf')
  })

  it('skips a skill over the entry cap, directories included, whole', async () => {
    const dir = claudeSkill('dirs')
    for (let i = 0; i < 2001; i++) mkdirSync(join(dir, `d${i}`))
    claudeSkill('small2')
    expect(await readdir(await geminiSkills())).toEqual(['small2'])
    // Thousands of folders made and walked: slow under a loaded machine's file system, not a hang.
  }, 30_000)

  it('skips a skill over the file cap whole', async () => {
    const dir = claudeSkill('huge')
    for (let i = 0; i < 2001; i++) writeFileSync(join(dir, `f${i}`), '')
    claudeSkill('small')
    expect(await readdir(await geminiSkills())).toEqual(['small'])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('huge'))
  }, 30_000)
})

describe('gemini clone robustness', () => {
  const manifestOf = async (dir: string) => JSON.parse(await readFile(join(dir, '.orbit-manifest.json'), 'utf8'))

  it('skips a broken symlink inside a skill and still clones the rest', async () => {
    const dir = claudeSkill('dangling', 'b', { 'ok.md': 'ok' })
    symlinkSync(join(root, 'missing'), join(dir, 'broken'))
    claudeSkill('other')
    const { dir: inj } = await refreshInjection('gemini', work, home, none)
    const base = join(inj, '.agents/skills')
    expect((await readdir(join(base, 'dangling'))).sort()).toEqual(['SKILL.md', 'ok.md'])
    expect(await readdir(base)).toEqual(expect.arrayContaining(['dangling', 'other']))
  })

  it('a clone failing midway is left out of the manifest and re-cloned on the next refresh', async () => {
    const bad = claudeSkill('bad', 'b', { 'z.md': 'z' })
    claudeSkill('good')
    chmodSync(join(bad, 'z.md'), 0o000)
    const { dir } = await refreshInjection('gemini', work, home, none)
    const base = join(dir, '.agents/skills')
    expect(await readdir(base)).toEqual(['good'])
    expect(Object.keys(await manifestOf(dir))).toEqual(['good'])
    chmodSync(join(bad, 'z.md'), 0o644)
    await refreshInjection('gemini', work, home, none)
    expect(await readFile(join(base, 'bad/z.md'), 'utf8')).toBe('z')
    expect(Object.keys(await manifestOf(dir)).sort()).toEqual(['bad', 'good'])
  })

  it('replaces a wrong-type stale entry at a skill path with a real directory', async () => {
    claudeSkill('typed')
    const { dir } = await refreshInjection('gemini', work, home, none)
    const path = join(dir, '.agents/skills/typed')
    execFileSync('chmod', ['-R', 'u+w', path])
    rmSync(path, { recursive: true })
    writeFileSync(path, 'a file where a directory belongs')
    await refreshInjection('gemini', work, home, none)
    expect((await lstat(path)).isDirectory()).toBe(true)
    expect(await readFile(join(path, 'SKILL.md'), 'utf8')).toContain('typed')
  })

  it('keeps the execute bit and recreates empty directories', async () => {
    const dir = claudeSkill('scripts', 'b', { 'run.sh': '#!/bin/sh' })
    chmodSync(join(dir, 'run.sh'), 0o755)
    mkdirSync(join(dir, 'empty'))
    const { dir: inj } = await refreshInjection('gemini', work, home, none)
    const base = join(inj, '.agents/skills/scripts')
    expect((await stat(join(base, 'run.sh'))).mode & 0o777).toBe(0o555)
    expect((await stat(join(base, 'SKILL.md'))).mode & 0o777).toBe(0o444)
    expect(await readdir(join(base, 'empty'))).toEqual([])
  })
})

describe('gemini clone stamp', () => {
  it('re-clones a file whose execute bit changed (C14)', async () => {
    const dir = claudeSkill('exec', 'b', { 'run.sh': '#!/bin/sh' })
    const { dir: inj } = await refreshInjection('gemini', work, home, none)
    const cloned = join(inj, '.agents/skills/exec/run.sh')
    expect((await stat(cloned)).mode & 0o777).toBe(0o444)
    const before = (await stat(join(dir, 'run.sh'))).mtimeMs
    chmodSync(join(dir, 'run.sh'), 0o755)
    expect((await stat(join(dir, 'run.sh'))).mtimeMs).toBe(before)
    await refreshInjection('gemini', work, home, none)
    expect((await stat(cloned)).mode & 0o777).toBe(0o555)
  })
})

describe('injectionDir', () => {
  it('the key is stable per folder realpath', async () => {
    const link = join(root, 'link')
    symlinkSync(work, link)
    const a = await injectionDir('claude', work)
    expect(await injectionDir('claude', link)).toBe(a)
    expect(a).toMatch(/\/skills\/claude\/[0-9a-f]{16}$/)
    expect(await injectionDir('codex', work)).not.toBe(a)
  })
})
