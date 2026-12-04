import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discover, foreignSkills, oneDiscoveryPerAction, type Skill } from '../../../src/main/skills/discover'
import { injectionDir, MAX_CLONED_SKILLS, predictClones, refreshInjection } from '../../../src/main/skills/inject'

/** Writes to a path ending in this fail (a full disk), when set. */
const failing: { suffix?: string } = {}
vi.mock('../../../src/main/fsAtomic', async (original) => {
  const real = await original<typeof import('../../../src/main/fsAtomic')>()
  return {
    ...real,
    writeFileAtomic: async (path: string, data: string | Uint8Array, mode: number) => {
      if (failing.suffix && path.endsWith(failing.suffix)) throw new Error('disk full')
      return real.writeFileAtomic(path, data, mode)
    },
  }
})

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

  it('a clone failing midway is left out of the manifest, judged not cloned with its size, and re-cloned on the next refresh', async () => {
    const bad = claudeSkill('bad', 'b', { 'z.md': 'z' })
    claudeSkill('good')
    chmodSync(join(bad, 'z.md'), 0o000)
    const { dir } = await refreshInjection('gemini', work, home, none)
    const base = join(dir, '.agents/skills')
    expect(await readdir(base)).toEqual(['good'])
    expect(Object.keys(await manifestOf(dir))).toEqual(['good'])
    const verdicts = JSON.parse(await readFile(join(dir, '.orbit-verdicts.json'), 'utf8'))
    expect(verdicts.bad).toEqual({ source: realpathSync(bad), bytes: expect.any(Number), cloned: false })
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

describe('predictClones', () => {
  const MB = 1024 * 1024
  /** The skills a gemini refresh is given for the folder, in order. */
  const candidates = async () => foreignSkills('gemini', await discover(work, home))
  const names = (skills: Skill[]) => skills.map((s) => s.name)
  /** Writes the folder's verdicts by hand: each skill cloned at the given size, unless `cloned` is false or it has none. */
  async function verdicts(entries: [Skill, number | null, boolean?][]): Promise<void> {
    const dir = await injectionDir('gemini', work)
    mkdirSync(dir, { recursive: true })
    const judged = Object.fromEntries(entries.map(([s, bytes, cloned = true]) => [s.name, { source: s.dir, bytes, cloned: cloned && bytes !== null }]))
    await writeFile(join(dir, '.orbit-verdicts.json'), JSON.stringify(judged))
  }

  it('offers exactly what the last refresh cloned, in order, and knows every skill', async () => {
    for (const n of ['a', 'b', 'c']) claudeSkill(n)
    const bad = claudeSkill('bad', 'b', { 'z.md': 'z' })
    chmodSync(join(bad, 'z.md'), 0o000)
    const { skills } = await refreshInjection('gemini', work, home, none)
    expect(names(skills)).toEqual(['a', 'b', 'c'])
    const predicted = await predictClones(work, await candidates())
    expect(names(predicted.skills)).toEqual(['a', 'b', 'c'])
    expect(predicted.stale).toBe(false)
  })

  it('a skill with no verdict, one whose verdict is from another folder, or one with only a manifest is not offered, and is stale', async () => {
    claudeSkill('kept')
    const moved = claudeSkill('moved')
    await refreshInjection('gemini', work, home, none)
    // `moved` now comes from another folder under the same name; `fresh` is new.
    rmSync(moved, { recursive: true })
    const elsewhere = join(home, '.codex/skills/moved')
    mkdirSync(elsewhere, { recursive: true })
    writeFileSync(join(elsewhere, 'SKILL.md'), '---\nname: moved\n---\nx')
    claudeSkill('fresh')
    const predicted = await predictClones(work, await candidates())
    expect(names(predicted.skills)).toEqual(['kept'])
    expect(predicted.stale).toBe(true)
    // A manifest of clones with no verdicts beside it (written before them) says nothing about a skill.
    const [kept] = await candidates()
    rmSync(join(await injectionDir('gemini', work), '.orbit-verdicts.json'))
    expect(await predictClones(work, [kept!])).toEqual({ skills: [], stale: true })
  })

  it('counts the byte cap in order, and a skill without a verdict as the most one skill can bring', async () => {
    for (const n of ['s1', 's2', 's3', 's4', 's5']) claudeSkill(n)
    const all = await candidates()
    const [s1, s2, s3, s4, s5] = all as [Skill, Skill, Skill, Skill, Skill]
    // 4 x 40 MB fit under 200 MB; s5 was left out by the cap, s2 could not be walked (it counts nothing).
    await verdicts([[s1, 40 * MB], [s2, null], [s3, 40 * MB], [s4, 40 * MB], [s5, 45 * MB, false]])
    expect(await predictClones(work, all)).toEqual({ skills: [s1, s3, s4], stale: false })
    // s2 unknown instead: it may bring up to 50 MB, so 40 + 50 + 40 + 40 = 170 MB still fits s4.
    await verdicts([[s1, 40 * MB], [s3, 40 * MB], [s4, 40 * MB], [s5, 45 * MB, false]])
    expect(await predictClones(work, all)).toEqual({ skills: [s1, s3, s4], stale: true })
    // s5 cloned at 40 MB last time: 170 + 40 = 210 MB if the unknown s2 brings its most, so s5 is held back until a
    // refresh knows.
    await verdicts([[s1, 40 * MB], [s3, 40 * MB], [s4, 40 * MB], [s5, 40 * MB]])
    expect(await predictClones(work, all)).toEqual({ skills: [s1, s3, s4], stale: true })
  })

  it('a verdict on a skill no longer given (removed) is stale: the one it kept out of the byte cap is judged again', async () => {
    for (const n of ['big', 'small']) claudeSkill(n)
    const [big, small] = (await candidates()) as [Skill, Skill]
    // `small` was left out because `big` filled the cap; `big` is gone now.
    await verdicts([[big, 190 * MB], [small, 20 * MB, false]])
    expect(await predictClones(work, [small])).toEqual({ skills: [], stale: true })
    // Once a refresh judged it alone, nothing is stale.
    await verdicts([[small, 20 * MB]])
    expect(await predictClones(work, [small])).toEqual({ skills: [small], stale: false })
  })

  it('a refresh that fails before judging the skills leaves the last verdicts', async () => {
    claudeSkill('kept')
    const { dir } = await refreshInjection('gemini', work, home, none)
    const written = async () => [await readFile(join(dir, '.orbit-manifest.json'), 'utf8'), await readFile(join(dir, '.orbit-verdicts.json'), 'utf8')]
    const before = await written()
    // A leftover the clean-up cannot remove (its folder will not give it up).
    const skills = join(dir, '.agents/skills')
    mkdirSync(join(skills, 'leftover/inner'), { recursive: true })
    writeFileSync(join(skills, 'leftover/inner/f'), 'f')
    chmodSync(skills, 0o555)
    await expect(refreshInjection('gemini', work, home, none)).rejects.toThrow()
    chmodSync(skills, 0o755)
    expect(await written()).toEqual(before)
    expect(names((await predictClones(work, await candidates())).skills)).toEqual(['kept'])
  })

  it('a refresh whose manifest cannot be written leaves no verdicts: the menu offers nothing it cannot back', async () => {
    claudeSkill('kept')
    const edit = claudeSkill('edit', 'v1')
    const { dir } = await refreshInjection('gemini', work, home, none)
    expect(names((await predictClones(work, await candidates())).skills)).toEqual(['edit', 'kept'])
    writeFileSync(join(edit, 'SKILL.md'), '---\nname: edit\ndescription: d\n---\nv2-longer')
    failing.suffix = '.orbit-manifest.json'
    try {
      await expect(refreshInjection('gemini', work, home, none)).rejects.toThrow('disk full')
    } finally {
      delete failing.suffix
    }
    await expect(stat(join(dir, '.orbit-verdicts.json'))).rejects.toThrow()
    expect(await predictClones(work, await candidates())).toEqual({ skills: [], stale: true })
  })

  it('applies the count cap in order: a skill pushed past it by new ones is not offered', async () => {
    for (let i = 0; i <= MAX_CLONED_SKILLS; i++) claudeSkill(`c${String(i).padStart(3, '0')}`)
    const all = await candidates()
    await verdicts(all.slice(1).map((s) => [s, 1] as [Skill, number]))
    // c000 is new and first; c200, known and cloned before, is now 201st.
    const predicted = await predictClones(work, all)
    expect(predicted.stale).toBe(true)
    expect(predicted.skills).toHaveLength(MAX_CLONED_SKILLS - 1)
    expect(names(predicted.skills)).not.toContain('c000')
    expect(names(predicted.skills)).not.toContain('c200')
  })
})
