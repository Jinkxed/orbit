import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { escapeRegExp } from '../../shared/text'
import { isMissing, statOf, subdirs } from '../fsErrors'
import { claudeProjectsDir, claudeTranscriptFile, SESSION_ID_RE } from '../providers/claude/history'
import { LOCAL_SESSION_ID_RE } from './paths'
import { readCoworkRecords, type CoworkRecord, type CoworkTranscript } from './records'

/** A Cowork session found to continue: its record, where its VM ran it, and its transcript. */
export type FoundCowork = CoworkRecord & { vmRoot: string; transcript: CoworkTranscript }

/**
 * Finds a Cowork session by its id (`local_<id>`) among Cowork's records (readCoworkRecords), with the transcript in its
 * own folder. Throws, saying what is missing, when the record (or a readable one), its CLI session, where it ran or its
 * transcript cannot be found.
 */
export async function findCoworkRecord(desktopSessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<FoundCowork> {
  if (!LOCAL_SESSION_ID_RE.test(desktopSessionId)) throw new Error(`Not a Cowork session id: ${desktopSessionId}`)
  const record = (await readCoworkRecords(env)).find((r) => r.desktopSessionId === desktopSessionId)
  if (!record) throw new Error(`Orbit cannot find Cowork session ${desktopSessionId}: its record is gone or unreadable`)
  const { cliSessionId, vmRoot, transcript } = record
  if (!SESSION_ID_RE.test(cliSessionId)) throw new Error(`Cowork session ${desktopSessionId} has no transcript to continue`)
  if (!vmRoot?.startsWith('/sessions/')) throw new Error(`Cowork session ${desktopSessionId} does not say where it ran`)
  if (!transcript) throw new Error(`Orbit cannot find the transcript of Cowork session ${desktopSessionId}`)
  return { ...record, vmRoot, transcript }
}

export interface ConvertDeps {
  env?: NodeJS.ProcessEnv
  /** Makes a new Scratch folder for a session Chad picked no folder for (sessions.ts newScratchFolder). */
  newScratchFolder: () => string
}

/**
 * A converted Cowork session: the Claude Code session's id, the folder it continues in, its transcript, and whether
 * the conversion made that folder (a new Scratch one).
 */
export interface ConvertedCowork {
  nativeRef: string
  folder: string
  path: string
  madeFolder: boolean
}

/**
 * Copies a Cowork session into a Claude Code session Orbit can continue (`claude --resume`): the target folder is the
 * first folder Chad picked for it, else a new Scratch folder. Every transcript line gets the new session id and the
 * `cli` entrypoint, and every string in it has the VM's paths put back on the host (coworkPaths), the target as the
 * CLI's cwd will be (resolved, realpath). The copy goes where Claude Code keeps that cwd's sessions
 * (claudeTranscriptFile); the Cowork original is only read. A line that is not JSON is copied as it is. Throws when the
 * session, its transcript or the picked folder is gone, or the copy cannot be written; the Scratch folder it made is
 * then removed while it holds nothing.
 */
export async function convertCoworkSession(desktopSessionId: string, deps: ConvertDeps): Promise<ConvertedCowork> {
  const env = deps.env ?? process.env
  const found = await findCoworkRecord(desktopSessionId, env)
  const picked = found.folder
  if (picked !== null && !(await statOf(picked))?.isDirectory()) throw new Error(`The folder Cowork session ${desktopSessionId} worked in is gone: ${picked}`)
  const folder = picked ?? deps.newScratchFolder()
  try {
    const cwd = await realpath(folder)
    const nativeRef = randomUUID()
    const rewrite = coworkPaths(found.vmRoot, await mountsOf(found), cwd)
    const path = claudeTranscriptFile(claudeProjectsDir(env), cwd, nativeRef)
    await copyConverted(found.transcript.path, path, (line) => convertLine(line, nativeRef, rewrite))
    return { nativeRef, folder, path, madeFolder: picked === null }
  } catch (err) {
    // Best effort: the conversion's own failure is the one to report.
    if (picked === null) await removeIfEmpty(folder).catch(() => {})
    throw err
  }
}

/**
 * Writes `from`'s lines, each through `convert` and ended by a newline, to `to` (0600), streamed line by line so a
 * transcript of any size is never held whole: into a temp file beside it, renamed over it once whole, and removed when
 * any step fails. The folder is made when missing.
 */
async function copyConverted(from: string, to: string, convert: (line: string) => string): Promise<void> {
  await mkdir(dirname(to), { recursive: true })
  const tmp = join(dirname(to), `.${basename(to)}.${randomUUID()}.tmp`)
  try {
    const lines = createInterface({ input: createReadStream(from), crlfDelay: Infinity })
    async function* converted(): AsyncGenerator<string> {
      for await (const line of lines) yield `${convert(line)}\n`
    }
    await pipeline(Readable.from(converted()), createWriteStream(tmp, { flags: 'wx', mode: 0o600 }))
    await chmod(tmp, 0o600)
    await rename(tmp, to)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}

/** Removes `dir` while it is empty; one that holds anything, or is gone, is left as it is. */
export async function removeIfEmpty(dir: string): Promise<void> {
  await rmdir(dir).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && !isMissing(err)) throw err
  })
}

/** The VM's mount points with the host folder each is: the picked folders by name, then the session's own subfolders. */
async function mountsOf(found: FoundCowork): Promise<[string, string][]> {
  return [...found.folders, ...(await subdirs(found.sessionDir))].map((f): [string, string] => [basename(f), f])
}

/**
 * How a Cowork transcript's strings come back to the host: `<vm>/mnt/<name>` becomes the host folder mounted there
 * (`mounts`, the first of a name wins), and what is left of `<vm>` becomes `target`. A prefix matches only where its
 * path name ends, so `<vm>x` or `<vm>/mnt/outputs2` is never taken for `<vm>` or `<vm>/mnt/outputs`.
 */
function coworkPaths(vmRoot: string, mounts: [string, string][], target: string): (s: string) => string {
  const to = new Map<string, string>()
  for (const [name, host] of mounts) if (!to.has(`${vmRoot}/mnt/${name}`)) to.set(`${vmRoot}/mnt/${name}`, host)
  to.set(vmRoot, target)
  const prefixes = [...to.keys()].sort((a, b) => b.length - a.length)
  const re = new RegExp(`(?:${prefixes.map(escapeRegExp).join('|')})(?![A-Za-z0-9._-])`, 'g')
  return (s) => (s.includes(vmRoot) ? s.replace(re, (m) => to.get(m)!) : s)
}

/** One transcript line converted: the new session id, the CLI's entrypoint, every string (and key) rewritten. */
function convertLine(line: string, nativeRef: string, rewrite: (s: string) => string): string {
  if (!line.trim()) return line
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return line
  }
  const out = deepRewrite(parsed, rewrite)
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    const record = out as Record<string, unknown>
    if ('sessionId' in record) record['sessionId'] = nativeRef
    if (record['entrypoint'] === 'local-agent') record['entrypoint'] = 'cli'
  }
  return JSON.stringify(out)
}

function deepRewrite(value: unknown, rewrite: (s: string) => string): unknown {
  if (typeof value === 'string') return rewrite(value)
  if (Array.isArray(value)) return value.map((v) => deepRewrite(v, rewrite))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [rewrite(k), deepRewrite(v, rewrite)]))
  }
  return value
}
