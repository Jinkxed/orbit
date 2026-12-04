import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Provider } from '../../shared/types'
import { writeFileAtomic } from '../fsAtomic'
import { parseJsonObject } from '../jsonl'
import { isInside, skillsDir } from '../paths'
import { serialByKey } from '../serial'
import { mapLimited, realOrResolved, warnOnce } from './common'
import { discover, foreignSkills, onePerAction, type Skill } from './discover'

const MANIFEST = '.orbit-manifest.json'
/** The last refresh's verdicts, apart from the manifest's file stamps: the `/` menu reads only these (predictClones). */
const VERDICTS = '.orbit-verdicts.json'

interface FileStamp {
  size: number
  mtimeMs: number
  /** Whether the file is executable, which the clone keeps: a chmod +x changes neither size nor mtime. */
  exec: boolean
}
interface ManifestEntry {
  source: string
  files: Record<string, FileStamp>
}
/** The last refresh's verdict on a skill it was given (one within the count cap), by name. */
interface Verdict {
  /** The skill folder the verdict is on. */
  source: string
  /** The bytes its walk found; null when it is no skill to clone (past its own caps, unreadable, or no SKILL.md inside). */
  bytes: number | null
  /** Whether it was cloned; a skill whose walk was fine is not when the skills before it took the byte cap, or the copy failed. */
  cloned: boolean
}
type Verdicts = Record<string, Verdict>

/** Refreshes of one injection folder, one at a time. */
const oneAtATime = serialByKey<string>()

/** The injection folder for a provider and working folder; its key is the hash of the folder's realpath. */
export async function injectionDir(provider: Provider, folder: string): Promise<string> {
  const real = await realOrResolved(folder)
  const key = createHash('sha256').update(real).digest('hex').slice(0, 16)
  return join(skillsDir(), provider, key)
}

/**
 * Bring the provider's injection folder for `folder` to exactly its foreign skills, and return the ones it now holds:
 * those linked (Claude, Codex) or cloned (Antigravity, within its caps). One named like a built-in command of the
 * provider's (`builtins`, read when the folder's turn comes, so the last refresh uses them as they are then) is left
 * out, as is one that could not be linked or cloned (so the set changes once it is repaired). Calls for one folder run
 * one at a time, and once per user action and built-in set (onePerAction), as discovery does.
 */
export function refreshInjection(provider: Provider, folder: string, home: string, builtins: () => readonly string[]): Promise<{ dir: string; skills: Skill[] }> {
  // Keyed on the built-ins as a set, case-folded as foreignSkills compares them: ones learned within the action (a live
  // list saved) make a refresh of their own.
  const set = [...new Set(builtins().map((name) => name.toLowerCase()))].sort()
  return onePerAction(`inject\0${provider}\0${folder}\0${home}\0${set.join('\0')}`, async () => {
    const dir = await injectionDir(provider, folder)
    return oneAtATime(dir, async () => {
      const found = await discover(folder, home)
      const skills = foreignSkills(provider, found, builtins())
      const held = provider === 'gemini' ? await syncClones(dir, skills) : await syncLinks(provider === 'claude' ? join(dir, '.claude', 'skills') : dir, skills)
      return { dir, skills: skills.filter((s) => held.has(s.name)) }
    })
  })
}

/** Links each skill into `root` (and nothing else stays there); the names linked now. */
async function syncLinks(root: string, skills: Skill[]): Promise<Set<string>> {
  await mkdir(root, { recursive: true })
  const want = new Map(skills.map((s) => [s.name, s.dir]))
  const linked = new Set<string>()
  for (const entry of await readdir(root)) {
    const path = join(root, entry)
    const target = (await lstat(path)).isSymbolicLink() ? await readlink(path) : null
    if (target !== null && target === want.get(entry)) {
      want.delete(entry)
      linked.add(entry)
    } else await rm(path, { recursive: true, force: true })
  }
  // Each link on its own: one that cannot be made is skipped (said once), and the rest of the folder still loads.
  for (const [name, target] of want) {
    await symlink(target, join(root, name), 'dir').then(
      () => linked.add(name),
      (e: unknown) => warnOnce(`${root}\0${name}\0${(e as Error).message}`, `skill ${name} not linked into ${root}: ${(e as Error).message}`),
    )
  }
  return linked
}

const MAX_ENTRIES = 2000
const MAX_DEPTH = 16
const MAX_BYTES = 50 * 1024 * 1024

interface SkillFile extends FileStamp {
  rel: string
  /** The regular file to copy: the entry itself, or what an in-bounds symlink resolves to. */
  abs: string
}

class OverCap extends Error {}

/**
 * The files of a skill to clone, walked with lstat. A repo is untrusted: a symlink is followed only when its realpath
 * stays inside the skill, one pointing outside is skipped with a warning, and each real directory is walked once (a
 * second path to it, a cycle or an alias, becomes an empty directory). Throws OverCap past the entry (files plus
 * directories), depth or size caps, so a skill is cloned whole or not at all.
 */
async function listFiles(skill: Skill): Promise<{ files: SkillFile[]; dirs: string[] }> {
  const root = await realpath(skill.dir)
  const files: SkillFile[] = []
  const dirs: string[] = []
  const visited = new Set<string>()
  let entries = 0
  let bytes = 0
  const walk = async (rel: string, abs: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new OverCap(`deeper than ${MAX_DEPTH} levels`)
    const info = await stat(abs)
    const id = `${info.dev}:${info.ino}`
    if (visited.has(id)) {
      warnOnce(`${skill.dir}\0${rel}`, `skill ${skill.name}: ${rel} reaches a folder already copied, left empty`)
      return
    }
    visited.add(id)
    for (const entry of await readdir(abs)) {
      if (++entries > MAX_ENTRIES) throw new OverCap(`more than ${MAX_ENTRIES} entries`)
      const path = join(abs, entry)
      const entryRel = join(rel, entry)
      const link = await lstat(path)
      let target = path
      let kind = link
      if (link.isSymbolicLink()) {
        const real = await realpath(path).catch(() => null)
        if (real === null || !isInside(root, real)) {
          warnOnce(`${skill.dir}\0${entryRel}`, `skill ${skill.name}: skipping ${entryRel}, a symlink that leaves the skill folder`)
          continue
        }
        target = real
        kind = await lstat(real)
      }
      if (kind.isDirectory()) {
        dirs.push(entryRel)
        await walk(entryRel, target, depth + 1)
      } else if (kind.isFile()) {
        bytes += kind.size
        if (bytes > MAX_BYTES) throw new OverCap(`more than ${MAX_BYTES / 1024 / 1024} MB`)
        files.push({ rel: entryRel, abs: target, size: kind.size, mtimeMs: kind.mtimeMs, exec: (kind.mode & 0o111) !== 0 })
      }
    }
  }
  await walk('', root, 0)
  return { files, dirs }
}

/** A cloned skill's files, from the sizes and times its walk read. */
function stamp(files: SkillFile[]): Record<string, FileStamp> {
  const stamps: Record<string, FileStamp> = {}
  for (const { rel, size, mtimeMs, exec } of [...files].sort((a, b) => a.rel.localeCompare(b.rel))) stamps[rel] = { size, mtimeMs, exec }
  return stamps
}
const sizeOf = (files: SkillFile[]): number => files.reduce((sum, f) => sum + f.size, 0)

/** How many skills are walked and cloned at once. */
const CLONE_CONCURRENCY = 4
/** The most skills, and bytes across them, cloned for one folder: past either, the rest (in the skills' order) are not cloned. */
export const MAX_CLONED_SKILLS = 200
export const MAX_CLONED_BYTES = 200 * 1024 * 1024

/** Make a tree removable: the clones are read-only, and a read-only directory cannot lose its entries. */
async function makeWritable(path: string): Promise<void> {
  const info = await lstat(path).catch(() => null)
  if (!info || info.isSymbolicLink()) return
  await chmod(path, info.isDirectory() ? 0o755 : 0o644)
  if (info.isDirectory()) await Promise.all((await readdir(path)).map((e) => makeWritable(join(path, e))))
}
async function removeTree(path: string): Promise<void> {
  await makeWritable(path)
  await rm(path, { recursive: true, force: true })
}

async function clone(dst: string, files: SkillFile[], emptyDirs: string[]): Promise<void> {
  const dirs = new Set<string>([dst])
  const track = (dir: string) => {
    for (let d = dir; isInside(dst, d) && !dirs.has(d); d = join(d, '..')) dirs.add(d)
  }
  await mkdir(dst, { recursive: true })
  for (const rel of emptyDirs) {
    await mkdir(join(dst, rel), { recursive: true })
    track(join(dst, rel))
  }
  for (const { rel, abs } of files) {
    const target = join(dst, rel)
    await mkdir(join(target, '..'), { recursive: true })
    const info = await lstat(abs)
    if (!info.isFile()) throw new Error(`not a regular file: ${abs}`)
    await copyFile(abs, target, constants.COPYFILE_FICLONE)
    await chmod(target, info.mode & 0o111 ? 0o555 : 0o444)
    track(join(target, '..'))
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) await chmod(d, 0o555)
}

/** A JSON object Orbit wrote, as text (to skip writing it unchanged) and parsed; empty when missing or unreadable. */
async function readRecord<T>(path: string): Promise<{ written: string | null; record: Record<string, T> }> {
  const written = await readFile(path, 'utf8').catch(() => null)
  return { written, record: parseJsonObject<Record<string, T>>(written) ?? {} }
}

/** `entries` as a JSON object in the skills' order (so an unchanged set writes the same text), written when it changed. */
async function writeInOrder<T>(path: string, written: string | null, skills: Skill[], entries: Map<string, T>): Promise<void> {
  const next: Record<string, T> = {}
  for (const skill of skills) if (entries.has(skill.name)) next[skill.name] = entries.get(skill.name)!
  const text = JSON.stringify(next)
  if (text !== written) await writeFileAtomic(path, text, 0o644)
}

/** Clones each skill, within the caps, into the Antigravity folder, recording a verdict on each; the names cloned now. */
async function syncClones(dir: string, skills: Skill[]): Promise<Set<string>> {
  const root = join(dir, '.agents', 'skills')
  await mkdir(root, { recursive: true })
  const manifestPath = join(dir, MANIFEST)
  const verdictsPath = join(dir, VERDICTS)
  const [{ written, record: old }, { written: judged }] = await Promise.all([readRecord<ManifestEntry>(manifestPath), readRecord<Verdict>(verdictsPath)])
  const cloned = new Map<string, ManifestEntry>()
  const verdicts = new Map<string, Verdict>()
  if (skills.length > MAX_CLONED_SKILLS) {
    warnOnce(`${dir}\0count`, `more than ${MAX_CLONED_SKILLS} skills to clone for Antigravity: only the first ${MAX_CLONED_SKILLS} are`)
  }
  const capped = skills.slice(0, MAX_CLONED_SKILLS)
  const want = new Set(capped.map((s) => s.name))
  const notCloned = async (skill: Skill, bytes: number | null, why: string) => {
    verdicts.set(skill.name, { source: skill.dir, bytes, cloned: false })
    warnOnce(`${skill.dir}\0${why}`, `skill ${skill.name} not cloned for Antigravity: ${why}`)
    await removeTree(join(root, skill.name)).catch(() => {})
  }
  for (const entry of await readdir(root)) if (!want.has(entry)) await removeTree(join(root, entry))
  // Each skill has a folder of its own, so several are walked, and then cloned, at once.
  const listed = await mapLimited(capped, CLONE_CONCURRENCY, async (skill) => {
    const found = await listFiles(skill).catch(async (e: unknown) => {
      await notCloned(skill, null, (e as Error).message)
      return null
    })
    // A clone without its SKILL.md (one that leaves the skill folder is not copied) is no skill to Antigravity: none
    // is made, so the catalog never offers it.
    if (found && !found.files.some((f) => f.rel === 'SKILL.md')) {
      await notCloned(skill, null, 'its SKILL.md is not a file inside the skill folder')
      return null
    }
    return found
  })
  // The byte cap across skills is counted in the skills' order, so which ones fit does not depend on timing.
  let bytes = 0
  const fits: { skill: Skill; files: SkillFile[]; dirs: string[]; size: number }[] = []
  for (const [i, skill] of capped.entries()) {
    const found = listed[i]
    if (!found) continue
    const size = sizeOf(found.files)
    bytes += size
    if (bytes <= MAX_CLONED_BYTES) fits.push({ skill, ...found, size })
    else await notCloned(skill, size, `the skills to clone pass ${MAX_CLONED_BYTES / 1024 / 1024} MB together`)
  }
  await mapLimited(fits, CLONE_CONCURRENCY, async ({ skill, files, dirs, size }) => {
    const dst = join(root, skill.name)
    try {
      const entry: ManifestEntry = { source: skill.dir, files: stamp(files) }
      const present = await lstat(dst).then((i) => i.isDirectory(), () => false)
      if (!present || JSON.stringify(old[skill.name]) !== JSON.stringify(entry)) {
        await removeTree(dst)
        await clone(dst, files, dirs)
      }
      cloned.set(skill.name, entry)
      verdicts.set(skill.name, { source: skill.dir, bytes: size, cloned: true })
    } catch (e) {
      await notCloned(skill, size, (e as Error).message)
    }
  })
  // Only a refresh that judged every skill writes these: one that failed before (its clean-up refused) leaves the last
  // ones, which still describe the clones it did not reach. Verdicts that may no longer match the clones (a write failed)
  // are removed, so the menu offers none until a refresh judges again.
  try {
    await writeInOrder(manifestPath, written, skills, cloned)
    await writeInOrder(verdictsPath, judged, skills, verdicts)
  } catch (e) {
    await rm(verdictsPath, { force: true }).catch(() => {})
    throw e
  }
  return new Set(cloned.keys())
}

/** The last verdict on `skill`: none when it is on another folder, or does not read as one. */
function verdictOn(verdicts: Verdicts, skill: Skill): Verdict | undefined {
  const verdict = Object.hasOwn(verdicts, skill.name) ? verdicts[skill.name] : undefined
  return verdict?.source === skill.dir && (verdict.bytes === null || typeof verdict.bytes === 'number') ? verdict : undefined
}

/**
 * The skills a refresh of `folder`'s Antigravity clones would hold now, from `skills` (the ones it would be given, in
 * order) and the last refresh's verdicts, without walking or copying a tree; and whether a refresh would judge anew
 * (stale): a skill within the count cap has no verdict (new, moved to another folder, or never refreshed), or a verdict
 * is on a skill no longer within it (removed, or pushed past the cap), which may have kept another out. The count cap is
 * applied in order, as a refresh does. A skill without a verdict is never offered, and counts against the byte cap as the
 * most one skill can bring (MAX_BYTES), so the one it may push out is not offered either. A verdict holds as of its
 * refresh: a skill that changed inside its folder since is judged anew at the next refresh (each session start and
 * each message sent runs one).
 */
export async function predictClones(folder: string, skills: readonly Skill[]): Promise<{ skills: Skill[]; stale: boolean }> {
  const { record: verdicts } = await readRecord<Verdict>(join(await injectionDir('gemini', folder), VERDICTS))
  const capped = skills.slice(0, MAX_CLONED_SKILLS)
  const held: Skill[] = []
  // A verdict on a skill no longer given (removed, or past the count cap now) may have kept another out of the byte cap.
  let stale = Object.keys(verdicts).length > capped.length
  let bytes = 0
  for (const skill of capped) {
    const verdict = verdictOn(verdicts, skill)
    if (!verdict) {
      stale = true
      bytes += MAX_BYTES
      continue
    }
    if (verdict.bytes === null) continue
    bytes += verdict.bytes
    if (verdict.cloned && bytes <= MAX_CLONED_BYTES) held.push(skill)
  }
  return { skills: held, stale }
}
