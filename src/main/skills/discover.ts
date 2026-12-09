import { AsyncLocalStorage } from 'node:async_hooks'
import { constants } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CommandSource } from '../../shared/commands'
import type { Provider } from '../../shared/types'
import { exists } from '../fsErrors'
import { mapLimited, warnOnce } from './common'
import { realOrResolved } from '../paths'

/** A folder that holds skills, and the providers that read it natively. */
export interface SkillSource {
  dir: string
  scope: 'global' | 'repo'
  natives: readonly Provider[]
}

export interface Skill {
  name: string
  description: string
  /** The skill folder's realpath (skill folders are often symlinks). */
  dir: string
  source: SkillSource
}

const GLOBAL: readonly (readonly [string, readonly Provider[]])[] = [
  ['.claude/skills', ['claude']],
  ['.agents/skills', ['codex']],
  ['.codex/skills', ['codex']],
  ['.gemini/config/skills', ['gemini']],
  ['.gemini/antigravity-cli/skills', ['gemini']],
  ['.gemini/skills', ['gemini']],
]
const REPO: readonly (readonly [string, readonly Provider[]])[] = [
  ['.claude/skills', ['claude']],
  ['.agents/skills', ['codex', 'gemini']],
]
const PROVIDER_ORDER: readonly Provider[] = ['claude', 'codex', 'gemini']
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** The longest skill name read: a longer one could not be linked under its name, and no CLI shows it whole. */
export const MAX_NAME = 64
/** The most skills read from one source (in name order), and how many are read at once. */
export const MAX_PER_SOURCE = 500
const READ_CONCURRENCY = 16

const skipping = (path: string, why: string): void => warnOnce(path, `skipping skill at ${path}: ${why}`)

/**
 * The folder and each parent up to its git root inclusive, never reaching home (its folders are global sources); the
 * folder alone outside a repo. Walked once per user action (onePerAction).
 */
const repoChain = (folder: string, home: string): Promise<string[]> => onePerAction(`chain\0${folder}\0${home}`, () => walkRepoChain(folder, home))

async function walkRepoChain(folder: string, home: string): Promise<string[]> {
  const [start, stop] = await Promise.all([realOrResolved(folder), realOrResolved(home)])
  const chain: string[] = []
  for (let dir = start; dir !== stop; dir = dirname(dir)) {
    chain.push(dir)
    // An unreadable .git reads as none: the walk goes on rather than failing discovery.
    if (await exists(join(dir, '.git')).catch(() => false)) return chain
    if (dirname(dir) === dir) break
  }
  return start === stop ? [] : [start]
}

/**
 * The folders skills are read from for a working folder: the global ones, then the repo's from the folder up. Two that
 * are one folder (one a symlink to the other, by realpath) are read once, as the first, read natively by every provider
 * either names.
 */
export async function skillSources(folder: string, home: string = homedir()): Promise<SkillSource[]> {
  const global = GLOBAL.map(([rel, natives]) => ({ dir: join(home, rel), scope: 'global' as const, natives }))
  const repo = (await repoChain(folder, home)).flatMap((dir) =>
    REPO.map(([rel, natives]) => ({ dir: join(dir, rel), scope: 'repo' as const, natives })),
  )
  const all: SkillSource[] = [...global, ...repo]
  const reals = await Promise.all(all.map((s) => realOrResolved(s.dir)))
  const byReal = new Map<string, SkillSource>()
  all.forEach((source, i) => {
    const first = byReal.get(reals[i]!)
    if (!first) byReal.set(reals[i]!, { ...source })
    else first.natives = [...new Set([...first.natives, ...source.natives])]
  })
  return [...byReal.values()]
}

/** The leading `---` block: single-line `key: value` plus `>` / `|` block scalars. No closing `---` means no frontmatter. */
export function frontmatter(text: string): Record<string, string> {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const fields: Record<string, string> = {}
  if (lines[0]?.trim() !== '---') return fields
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  if (end < 0) return fields
  for (let i = 1; i < end; i++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]!)
    if (!match) continue
    const value = match[2]!.trim()
    const block = /^([>|])[+-]?$/.exec(value)
    if (!block) {
      fields[match[1]!] = value.replace(/^(["'])(.*)\1$/, '$2')
      continue
    }
    const body: string[] = []
    while (i + 1 < end && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')) body.push(lines[++i]!.trim())
    fields[match[1]!] = body.join(block[1] === '>' ? ' ' : '\n').trim()
  }
  return fields
}

/** How much of a SKILL.md is read at a time: its frontmatter, not its body, is all discovery needs. */
const HEAD_CHUNK = 4096
/** The most of a SKILL.md read for its frontmatter: one that has not closed by then counts as none. */
export const HEAD_LIMIT = 64 * 1024
const NEWLINE = 0x0a

/**
 * A SKILL.md's start, read until its frontmatter closes or shows it has none (or the file ends); null when there is no
 * file. Only whole lines are looked at, each once (a running offset over what was read). A frontmatter still open after
 * HEAD_LIMIT bytes reads as none ('').
 */
async function readHead(path: string): Promise<string | null> {
  // Non-blocking, so a FIFO (or a device) named SKILL.md opens at once and is turned away below, not read forever.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (!file) return null
  try {
    if (!(await file.stat()).isFile()) throw new Error('SKILL.md is not a regular file')
    const buf = Buffer.alloc(HEAD_LIMIT)
    let length = 0
    // Where the first line not looked at yet starts, and how many lines were looked at.
    let scanned = 0
    let lines = 0
    while (length < HEAD_LIMIT) {
      const { bytesRead } = await file.read(buf, length, Math.min(HEAD_CHUNK, HEAD_LIMIT - length), length)
      if (bytesRead === 0) return buf.toString('utf8', 0, length)
      length += bytesRead
      for (let nl = buf.indexOf(NEWLINE, scanned); nl !== -1 && nl < length; nl = buf.indexOf(NEWLINE, scanned)) {
        const line = buf.toString('utf8', scanned, nl).replace(/^\uFEFF/, '').trim()
        scanned = nl + 1
        // The first line opens the frontmatter or shows there is none; after it, a `---` line closes it.
        if (lines++ === 0 ? line !== '---' : line === '---') return buf.toString('utf8', 0, length)
      }
    }
    return ''
  } finally {
    await file.close()
  }
}

async function readSkill(source: SkillSource, entry: string): Promise<Skill | null> {
  const path = join(source.dir, entry)
  try {
    const dir = await realpath(path)
    if (!(await stat(dir)).isDirectory()) return null
    const text = await readHead(join(dir, 'SKILL.md'))
    if (text === null) return null
    const fields = frontmatter(text)
    const name = fields.name || entry
    if (name.length > MAX_NAME) {
      skipping(path, `its name is longer than ${MAX_NAME} characters`)
      return null
    }
    if (!SAFE_NAME.test(name)) {
      skipping(path, `unsafe name "${name}"`)
      return null
    }
    return { name, description: fields.description ?? '', dir, source }
  } catch (e) {
    skipping(path, (e as Error).message)
    return null
  }
}

async function readSource(source: SkillSource): Promise<Skill[]> {
  const entries = (await readdir(source.dir).catch(() => [])).sort()
  if (entries.length > MAX_PER_SOURCE) {
    warnOnce(`${source.dir}\0cap`, `${source.dir} holds more than ${MAX_PER_SOURCE} skills: only the first ${MAX_PER_SOURCE} by name are read`)
  }
  const skills = await mapLimited(entries.slice(0, MAX_PER_SOURCE), READ_CONCURRENCY, (entry) => readSkill(source, entry))
  return skills.filter((s): s is Skill => s !== null)
}

/** A user action's reads in flight or done, by what they read, while it runs (oneDiscoveryPerAction). */
interface Action {
  reads: Map<string, Promise<unknown>>
  open: boolean
}
const actions = new AsyncLocalStorage<Action>()

/**
 * Runs `fn` as one user action (a message sent, a menu opened): every discover() inside it for one folder and home
 * shares one read of the disk, and so do the repo walk and each provider's injection refresh (onePerAction), so the `/`
 * menu's list and the injection a send refreshes read the skills once. Once the action ends its reads are never served
 * again, even to work it started that runs on (a child's events, a timer), so the next read sees the skills as they
 * are then.
 */
export async function oneDiscoveryPerAction<T>(fn: () => Promise<T>): Promise<T> {
  const action: Action = { reads: new Map(), open: true }
  try {
    return await actions.run(action, fn)
  } finally {
    action.open = false
    action.reads.clear()
  }
}

/** `read`, shared by every call with this `key` inside one user action (oneDiscoveryPerAction); read afresh outside one. */
export function onePerAction<T>(key: string, read: () => Promise<T>): Promise<T> {
  const action = actions.getStore()
  if (!action?.open) return read()
  const shared = (action.reads.get(key) as Promise<T> | undefined) ?? read()
  action.reads.set(key, shared)
  return shared
}

/** Every skill on the machine that applies to a working folder, in source order (global, then repo nearest first). */
export function discover(folder: string, home: string = homedir()): Promise<Skill[]> {
  return onePerAction(`discover\0${folder}\0${home}`, () => readAll(folder, home))
}

async function readAll(folder: string, home: string): Promise<Skill[]> {
  const sources = await skillSources(folder, home)
  return (await Promise.all(sources.map(readSource))).flat()
}

/** The names Antigravity's workspace workflows (`.agents/workflows`, `.agent/workflows`, `*.md`) take, from the folder up to its git root. */
export async function workspaceWorkflows(folder: string, home: string = homedir()): Promise<Set<string>> {
  const dirs = (await repoChain(folder, home)).flatMap((dir) => [join(dir, '.agents/workflows'), join(dir, '.agent/workflows')])
  const lists = await Promise.all(dirs.map((dir) => readdir(dir).catch(() => [] as string[])))
  return new Set(lists.flat().flatMap((file) => (file.endsWith('.md') ? [file.slice(0, -3)] : [])))
}

/** Where a skill comes from, as the menu labels it: the repo, else `provider` when it reads it natively, else the first that does. */
export function sourceOf(skill: Skill, provider?: Provider): CommandSource {
  if (skill.source.scope === 'repo') return 'repo'
  return provider && skill.source.natives.includes(provider) ? provider : skill.source.natives[0]!
}

/** Global before repo (as Claude ranks personal above project, so a cloned repo cannot shadow Chad's own skill), then claude, codex, gemini. */
function rank(skill: Skill): number {
  const provider = PROVIDER_ORDER.indexOf(skill.source.natives[0]!)
  return (skill.source.scope === 'global' ? 0 : PROVIDER_ORDER.length) + provider
}

/**
 * The skills a provider does not read itself, one per name: global before repo, then claude, codex, gemini. Names that
 * differ only in case are one name (a case-insensitive volume holds one link for both), kept as the chosen skill spells
 * it. A name the provider has natively, or as one of its built-in commands (`builtins`), in any case, is never offered:
 * the skill would shadow it.
 */
export function foreignSkills(provider: Provider, skills: readonly Skill[], builtins: Iterable<string> = []): Skill[] {
  const native = (s: Skill) => s.source.natives.includes(provider)
  // Case-folded, as the names are one on a case-insensitive volume: a native `Commit` blocks a foreign `commit`.
  const taken = new Set([...skills.filter(native).map((s) => s.name), ...builtins].map((name) => name.toLowerCase()))
  const best = new Map<string, Skill>()
  for (const skill of skills) {
    const key = skill.name.toLowerCase()
    if (native(skill) || taken.has(key)) continue
    const current = best.get(key)
    if (!current || rank(skill) < rank(current)) best.set(key, skill)
  }
  return [...best.values()]
}
