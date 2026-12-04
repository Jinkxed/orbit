import { execFileSync } from 'node:child_process'
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discover, foreignSkills, HEAD_LIMIT, oneDiscoveryPerAction, skillSources, sourceOf, type Skill } from '../../../src/main/skills/discover'

let root: string
let home: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-skills-')))
  home = join(root, 'home')
  mkdirSync(home)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function skill(base: string, folder: string, body = '---\nname: x\n---\nbody'): string {
  const dir = join(base, folder)
  mkdirSync(dir, { recursive: true })
  if (body) writeFileSync(join(dir, 'SKILL.md'), body)
  return dir
}
const named = (name: string, description = '') => `---\nname: ${name}\ndescription: ${description}\n---\n`
const slug = (f: string) => f.replace(/^\W+/, '').replace(/\W+/g, '-')
const names = (skills: Skill[]) => skills.map((s) => s.name).sort()

describe('discover', () => {
  it('lists global skills from every provider folder', async () => {
    const folders: [string, string[]][] = [
      ['.claude/skills', ['claude']],
      ['.agents/skills', ['codex']],
      ['.codex/skills', ['codex']],
      ['.gemini/config/skills', ['gemini']],
      ['.gemini/antigravity-cli/skills', ['gemini']],
      ['.gemini/skills', ['gemini']],
    ]
    for (const [folder] of folders) skill(join(home, folder), 's', named(slug(folder)))
    const work = join(root, 'work')
    mkdirSync(work)
    const found = await discover(work, home)
    expect(found).toHaveLength(6)
    for (const [folder, natives] of folders) {
      const hit = found.find((s) => s.name === slug(folder))!
      expect(hit.source.scope).toBe('global')
      expect(hit.source.natives).toEqual(natives)
    }
  })

  it('walks from the folder up to the git root', async () => {
    const r = join(root, 'R')
    mkdirSync(join(r, '.git'), { recursive: true })
    skill(join(r, '.claude/skills'), 'a', named('a'))
    skill(join(r, 'sub/.agents/skills'), 'b', named('b'))
    skill(join(root, '.claude/skills'), 'outside', named('outside'))
    const found = await discover(join(r, 'sub'), home)
    expect(names(found)).toEqual(['a', 'b'])
    expect(found.find((s) => s.name === 'a')!.source).toMatchObject({ scope: 'repo', natives: ['claude'] })
    expect(found.find((s) => s.name === 'b')!.source).toMatchObject({ scope: 'repo', natives: ['codex', 'gemini'] })
  })

  it('treats a .git file (a worktree) as the root too', async () => {
    const r = join(root, 'R')
    mkdirSync(join(r, 'sub'), { recursive: true })
    writeFileSync(join(r, '.git'), 'gitdir: elsewhere')
    skill(join(r, '.claude/skills'), 'a', named('a'))
    expect(names(await discover(join(r, 'sub'), home))).toEqual(['a'])
  })

  it('outside a repo only the folder itself is read', async () => {
    const parent = join(root, 'p')
    const folder = join(parent, 'f')
    skill(join(parent, '.claude/skills'), 'parentSkill', named('parent'))
    skill(join(folder, '.claude/skills'), 'own', named('own'))
    expect(names(await discover(folder, home))).toEqual(['own'])
  })

  it('name and description come from frontmatter, else the folder name', async () => {
    const f = join(root, 'f')
    skill(join(f, '.claude/skills'), 'dep-skill', '---\nname: "deploy"\ndescription: \'Ship it\'\n---\nbody')
    skill(join(f, '.claude/skills'), 'plain-skill', 'no frontmatter here')
    const found = await discover(f, home)
    const deploy = found.find((s) => s.name === 'deploy')!
    expect(deploy.description).toBe('Ship it')
    expect(found.find((s) => s.name === 'plain-skill')).toMatchObject({ description: '' })
  })

  it('dir is the realpath of a symlinked skill folder', async () => {
    const real = skill(join(root, 'elsewhere'), 'real', named('linked'))
    mkdirSync(join(home, '.claude/skills'), { recursive: true })
    symlinkSync(real, join(home, '.claude/skills/linked'))
    const [found] = await discover(join(root, 'work'), home)
    expect(found!.dir).toBe(real)
  })

  it('skips folders without SKILL.md, broken symlinks, unsafe names and missing sources', async () => {
    const base = join(home, '.claude/skills')
    skill(base, 'empty', '')
    mkdirSync(base, { recursive: true })
    symlinkSync(join(root, 'nowhere'), join(base, 'broken'))
    skill(base, 'bad', named('../evil'))
    skill(base, 'spaced', named('has space'))
    writeFileSync(join(base, 'file.md'), 'not a folder')
    skill(base, 'good', named('good'))
    const found = await discover(join(root, 'work'), home)
    expect(names(found)).toEqual(['good'])
    expect(console.warn).toHaveBeenCalled()
  })

  it('skips a name longer than 64 characters (S1)', async () => {
    skill(join(home, '.claude/skills'), 'long', named('a'.repeat(300)))
    skill(join(home, '.claude/skills'), 'edge', named('b'.repeat(64)))
    expect(names(await discover(join(root, 'work'), home))).toEqual(['b'.repeat(64)])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('longer than 64'))
  })

  it('reads at most 500 skills from one source, and says so (S2)', async () => {
    const base = join(home, '.claude/skills')
    for (let i = 0; i < 600; i++) skill(base, `s${String(i).padStart(3, '0')}`, '---\ndescription: d\n---\n')
    const found = await discover(join(root, 'work'), home)
    expect(found).toHaveLength(500)
    expect(found[0]!.name).toBe('s000')
    expect(found[499]!.name).toBe('s499')
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('more than 500 skills'))
  })

  it('a FIFO named SKILL.md is skipped without stalling discovery (C13)', async () => {
    const base = join(home, '.claude/skills')
    mkdirSync(join(base, 'fifo'), { recursive: true })
    const fifo = join(base, 'fifo', 'SKILL.md')
    execFileSync('mkfifo', [fifo])
    skill(base, 'good', named('good'))
    try {
      const result = await Promise.race([
        discover(join(root, 'work'), home),
        new Promise<'stalled'>((r) => setTimeout(() => r('stalled'), 2000)),
      ])
      expect(result).not.toBe('stalled')
      expect(names(result as Skill[])).toEqual(['good'])
    } finally {
      // A reader stalled on the FIFO is released by a writer opening it.
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK))
      } catch {}
    }
  })

  it('warns once per path', async () => {
    skill(join(home, '.claude/skills'), 'bad', named('../evil'))
    await discover(join(root, 'work'), home)
    await discover(join(root, 'work'), home)
    const bad = (console.warn as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).includes('bad'))
    expect(bad).toHaveLength(1)
  })
})

describe('home as a repo', () => {
  it('reads home skills once, as global, when home holds a .git', async () => {
    mkdirSync(join(home, '.git'))
    skill(join(home, '.claude/skills'), 'h', named('h'))
    skill(join(home, '.agents/skills'), 'a', named('a'))
    const found = await discover(home, home)
    expect(names(found)).toEqual(['a', 'h'])
    expect(found.every((s) => s.source.scope === 'global')).toBe(true)
  })

  it('does not climb into home from a folder under it', async () => {
    mkdirSync(join(home, '.git'))
    skill(join(home, '.claude/skills'), 'h', named('h'))
    const work = join(home, 'proj')
    skill(join(work, '.claude/skills'), 'own', named('own'))
    const found = await discover(work, home)
    expect(names(found)).toEqual(['h', 'own'])
    expect(found.find((s) => s.name === 'h')!.source.scope).toBe('global')
  })

  it('skips a repo dir that is a symlink to a global dir', async () => {
    const r = join(root, 'R')
    mkdirSync(join(r, '.git'), { recursive: true })
    mkdirSync(join(r, '.claude'))
    skill(join(home, '.claude/skills'), 'g', named('g'))
    symlinkSync(join(home, '.claude/skills'), join(r, '.claude/skills'))
    const found = await discover(r, home)
    expect(found).toHaveLength(1)
    expect(found[0]!.source.scope).toBe('global')
  })
})

describe('discover: one folder read once', () => {
  it('reads a global folder that is a symlink to another once, read natively by both providers, labeled for each', async () => {
    skill(join(home, '.agents/skills'), 'shared', named('shared'))
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(join(home, '.agents/skills'), join(home, '.claude/skills'))
    const found = await discover(join(root, 'work'), home)
    expect(found.map((s) => s.name)).toEqual(['shared'])
    expect(found[0]!.source).toMatchObject({ scope: 'global', natives: ['claude', 'codex'] })
    // Native to both, so neither gets it injected; Gemini does.
    expect(foreignSkills('claude', found)).toEqual([])
    expect(foreignSkills('codex', found)).toEqual([])
    expect(foreignSkills('gemini', found).map((s) => s.name)).toEqual(['shared'])
    expect([sourceOf(found[0]!, 'codex'), sourceOf(found[0]!, 'claude'), sourceOf(found[0]!)]).toEqual(['codex', 'claude', 'claude'])
  })

  it('a repo .agents folder that is a symlink to the global one is read once, native to Gemini too', async () => {
    const r = join(root, 'R')
    mkdirSync(join(r, '.git'), { recursive: true })
    mkdirSync(join(r, '.agents'))
    skill(join(home, '.agents/skills'), 'g', named('g'))
    symlinkSync(join(home, '.agents/skills'), join(r, '.agents/skills'))
    const found = await discover(r, home)
    expect(found).toHaveLength(1)
    expect(found[0]!.source).toMatchObject({ scope: 'global', natives: ['codex', 'gemini'] })
    expect(foreignSkills('gemini', found)).toEqual([])
  })
})

describe('oneDiscoveryPerAction', () => {
  it('shares one read per folder within an action, and reads afresh after it, even for work it started', async () => {
    const work = join(root, 'work')
    mkdirSync(work)
    skill(join(home, '.claude/skills'), 'first', named('first'))
    let later!: () => Promise<Skill[]>
    await oneDiscoveryPerAction(async () => {
      const a = await discover(work, home)
      skill(join(home, '.claude/skills'), 'second', named('second'))
      // Within the action: the same read, the skill made meanwhile not seen yet.
      expect(await discover(work, home)).toBe(a)
      expect(names(a)).toEqual(['first'])
      later = () => discover(work, home)
    })
    // Work the action started that runs on after it reads the skills as they are now.
    expect(names(await later())).toEqual(['first', 'second'])
    expect(names(await discover(work, home))).toEqual(['first', 'second'])
  })

  it('outside any action every call reads the disk', async () => {
    const work = join(root, 'work')
    mkdirSync(work)
    const a = await discover(work, home)
    expect(await discover(work, home)).not.toBe(a)
  })
})

describe('frontmatter', () => {
  const desc = async (body: string) => {
    const f = join(root, 'f')
    skill(join(f, '.claude/skills'), 'fm', body)
    return (await discover(f, home)).find((s) => s.dir.endsWith('/fm'))!
  }

  it('folds a > block scalar into one line, with the - variant', async () => {
    for (const marker of ['>', '>-']) {
      const s = await desc(`---\nname: fm\ndescription: ${marker}\n  first line\n  second line\nother: x\n---\n`)
      expect(s.description).toBe('first line second line')
    }
  })

  it('keeps newlines in a | block scalar, with the - variant', async () => {
    for (const marker of ['|', '|-']) {
      const s = await desc(`---\nname: fm\ndescription: ${marker}\n  one\n  two\n---\n`)
      expect(s.description).toBe('one\ntwo')
    }
  })

  it('reads a block scalar that ends the block at the closing fence', async () => {
    expect((await desc('---\ndescription: >\n  only\n---\n')).description).toBe('only')
  })

  it('strips a leading BOM before the fence', async () => {
    const s = await desc('\uFEFF---\nname: fm\ndescription: hi\n---\n')
    expect(s).toMatchObject({ name: 'fm', description: 'hi' })
  })

  it('reads a frontmatter longer than one read, and one that closes at a read boundary', async () => {
    const long = 'x'.repeat(10_000)
    expect((await desc(`---\nname: fm\ndescription: ${long}\n---\n${'body '.repeat(50_000)}`)).description).toBe(long)
    for (const pad of [4096 - 25, 4096 - 24, 4096 - 23, 4096 - 20]) {
      const text = `---\ndescription: ${'y'.repeat(pad)}\n---\nbody`
      expect((await desc(text)).description, String(pad)).toBe('y'.repeat(pad))
    }
    // A closing fence with no newline after it ends the file: still read whole.
    expect((await desc('---\ndescription: end\n---')).description).toBe('end')
  })

  it('reads at most HEAD_LIMIT bytes: a frontmatter still open by then is none, even when it closes later', async () => {
    const filler = 'x: y\n'.repeat(Math.ceil(HEAD_LIMIT / 5))
    // Closes past the limit: a read beyond it would take this name.
    expect(await desc(`---\nname: past-the-limit\ndescription: never\n${filler}---\n`)).toMatchObject({ name: 'fm', description: '' })
    expect(await desc(`---\nname: past-the-limit\n${filler}`)).toMatchObject({ name: 'fm', description: '' })
    // One that closes just inside the limit reads whole.
    const inside = 'x: y\n'.repeat(Math.floor((HEAD_LIMIT - 200) / 5))
    expect(await desc(`---\nname: fm\ndescription: inside\n${inside}---\n${'body\n'.repeat(50_000)}`)).toMatchObject({ description: 'inside' })
  })

  it('treats an unterminated block as no frontmatter', async () => {
    const s = await desc('---\nname: other\ndescription: nope\nbody never closes')
    expect(s).toMatchObject({ name: 'fm', description: '' })
  })
})

describe('skillSources', () => {
  it('lists global sources then repo sources, nearest first', async () => {
    const r = join(root, 'R')
    mkdirSync(join(r, '.git'), { recursive: true })
    mkdirSync(join(r, 'sub'))
    const sources = await skillSources(join(r, 'sub'), home)
    const repo = sources.filter((s) => s.scope === 'repo').map((s) => s.dir)
    expect(repo).toEqual([
      join(r, 'sub/.claude/skills'),
      join(r, 'sub/.agents/skills'),
      join(r, '.claude/skills'),
      join(r, '.agents/skills'),
    ])
    expect(sources.filter((s) => s.scope === 'global')).toHaveLength(6)
  })
})

describe('foreignSkills', () => {
  const mk = (name: string, scope: 'global' | 'repo', natives: ('claude' | 'codex' | 'gemini')[]): Skill => ({
    name,
    description: '',
    dir: `/${scope}/${natives.join('')}/${name}`,
    source: { dir: `/${scope}/${natives.join('')}`, scope, natives },
  })

  it('drops what the provider reads natively and native names', () => {
    const skills = [
      mk('simplify', 'global', ['claude']),
      mk('simplify', 'global', ['codex']),
      mk('voice', 'global', ['codex']),
    ]
    expect(foreignSkills('claude', skills).map((s) => s.name)).toEqual(['voice'])
  })

  it("never offers a foreign skill named like one of the provider's built-in commands, in any case (K4)", () => {
    const skills = [mk('review', 'global', ['codex']), mk('Compact', 'global', ['codex']), mk('voice', 'global', ['codex'])]
    expect(foreignSkills('claude', skills, ['review', 'compact']).map((s) => s.name)).toEqual(['voice'])
    expect(foreignSkills('claude', skills).map((s) => s.name)).toEqual(['review', 'Compact', 'voice'])
  })

  it('a repo .agents skill is native to codex and gemini, foreign to claude', () => {
    const s = mk('shared', 'repo', ['codex', 'gemini'])
    expect(foreignSkills('codex', [s])).toEqual([])
    expect(foreignSkills('gemini', [s])).toEqual([])
    expect(foreignSkills('claude', [s])).toEqual([s])
  })

  it('foreign duplicates prefer global, then claude, codex, gemini (S5: a repo cannot shadow a personal skill)', () => {
    const globalX = mk('x', 'global', ['claude'])
    const repoX = mk('x', 'repo', ['claude'])
    const claudeY = mk('y', 'global', ['claude'])
    const codexY = mk('y', 'global', ['codex'])
    const found = foreignSkills('gemini', [repoX, codexY, globalX, claudeY])
    expect(found).toHaveLength(2)
    expect(found).toContain(globalX)
    expect(found).toContain(claudeY)
  })

  it('foreign names that differ only in case are one skill, by the same precedence, spelled as chosen (S1, C12)', () => {
    const upper = mk('Commit', 'global', ['claude'])
    const lower = mk('commit', 'global', ['codex'])
    expect(foreignSkills('gemini', [lower, upper])).toEqual([upper])
    const repoLower = mk('commit', 'repo', ['claude'])
    expect(foreignSkills('gemini', [repoLower, lower])).toEqual([lower])
  })

  it('a native name blocks a foreign one that differs only in case (R12)', () => {
    const native = mk('Commit', 'global', ['claude'])
    const foreign = mk('commit', 'global', ['codex'])
    expect(foreignSkills('claude', [native, foreign])).toEqual([])
  })
})

describe('sourceOf', () => {
  it('is repo for repo scope, else the first native provider', () => {
    const base = { name: 'n', description: '', dir: '/d' }
    expect(sourceOf({ ...base, source: { dir: '/s', scope: 'repo', natives: ['claude'] } })).toBe('repo')
    expect(sourceOf({ ...base, source: { dir: '/s', scope: 'global', natives: ['codex'] } })).toBe('codex')
  })
})
