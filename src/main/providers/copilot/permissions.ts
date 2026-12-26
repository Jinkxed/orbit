import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { copilotHome, eventFile } from './record'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { isRecord } from '../../../shared/guards'
import { isMissing } from '../../fsErrors'
import { object } from './protocol'

const SAVED_APPROVALS = 'Copilot CLI has saved approvals for this session or location. Review them in Terminal before continuing in Orbit with Manual permissions.'
const UNVERIFIED = 'Orbit could not verify Copilot CLI’s saved permissions. Review this session in Terminal.'
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

async function openRegular(path: string) {
  const file = await open(path, READ_FLAGS).catch((err: unknown) => {
    if (isMissing(err)) return null
    throw err
  })
  if (!file) return null
  if ((await file.stat()).isFile()) return file
  await file.close()
  throw new Error(UNVERIFIED)
}

async function config(path: string, signal: AbortSignal, jsonc = false): Promise<Record<string, unknown> | null> {
  const file = await openRegular(path)
  if (!file) return null
  try {
    if ((await file.stat()).size > 1024 * 1024) throw new Error(UNVERIFIED)
    let text = await file.readFile({ encoding: 'utf8', signal })
    if (jsonc) {
      // Preserve quoted strings while removing comments and trailing commas from CLI settings.
      const strings = '"(?:[^"\\\\]|\\\\.)*"'
      text = text.replace(new RegExp(`${strings}|/\\*[\\s\\S]*?\\*/|//[^\\r\\n]*`, 'g'), token => token.startsWith('"') ? token : ' ')
      text = text.replace(new RegExp(`${strings}|,(?=\\s*[}\\]])`, 'g'), token => token === ',' ? '' : token)
    }
    const value: unknown = JSON.parse(text)
    if (!isRecord(value)) throw new Error(UNVERIFIED)
    return value
  } finally {
    await file.close()
  }
}

/** Native project grants can be keyed to a main checkout when cwd is in a linked worktree. */
async function locationPaths(folder: string): Promise<Set<string>> {
  const locations = new Set([resolve(folder)])
  let dir = await realpath(folder)
  for (;;) {
    locations.add(dir)
    const dotGit = join(dir, '.git')
    const git = await lstat(dotGit).catch((err: unknown) => {
      if (isMissing(err)) return null
      throw err
    })
    if (git?.isFile()) {
      const gitdir = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8'))?.[1]?.trim()
      if (!gitdir) throw new Error(UNVERIFIED)
      const gitPath = resolve(dir, gitdir)
      const common = await readFile(join(gitPath, 'commondir'), 'utf8').catch((err: unknown) => {
        if (isMissing(err)) return ''
        throw err
      })
      if (common.trim()) locations.add(dirname(await realpath(resolve(gitPath, common.trim()))))
    }
    const parent = dirname(dir)
    if (git || parent === dir) return locations
    dir = parent
  }
}

const hasEntries = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : value != null &&
  (!isRecord(value) || Object.keys(value).length > 0)

async function hasProjectGrants(folder: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<boolean> {
  const dir = copilotHome(env)
  const permissions = await config(join(dir, 'permissions-config.json'), signal) ??
    await config(join(dir, 'permissions-config'), signal)
  if (hasEntries(permissions?.cross_location_approvals)) return true
  const locations = object(permissions?.locations)
  const paths = await locationPaths(folder)
  for (const path of paths) {
    const grants = object(locations[path])
    if (hasEntries(grants.tool_approvals) || hasEntries(grants.allowed_directories)) return true
  }
  const settings = [join(dir, 'settings.json'), ...[...paths].flatMap(path =>
    ['settings.json', 'settings.local.json'].map(name => join(path, '.github', 'copilot', name)))]
  for (const path of settings) if (hasEntries((await config(path, signal, true))?.allowedUrls)) return true
  return false
}

// A CLI can rewrite the log during compaction. Only an unchanged file may reuse its approval check.
// Store metadata alone, never conversation text or a grant. Bound the cache even across long app lifetimes.
const checked = new Map<string, string>()
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':')

/** Copilot v1 can report Manual while silently restoring grants from an earlier CLI turn. */
async function hasSessionGrants(path: string, signal: AbortSignal): Promise<boolean> {
  const file = await openRegular(path)
  if (!file) throw new Error('This Copilot session has no local record. Open it in Copilot CLI before retrying.')
  try {
    const before = stamp(await file.stat({ bigint: true }))
    if (checked.get(path) === before) return false
    const stream = file.createReadStream({ autoClose: false, signal })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        signal.throwIfAborted()
        // Only permission events are needed. The native record can contain the session's entire conversation.
        if (!/"type"\s*:\s*"(?:session\.permission_grants_recorded|permission\.completed)"/.test(line)) continue
        const event = object(JSON.parse(line))
        const result = object(object(event.data).result)
        if (event.type === 'session.permission_grants_recorded' || (
          event.type === 'permission.completed' && result.kind === 'approved-for-session'
        )) return true
      }
    } finally {
      lines.close()
      stream.destroy()
    }
    signal.throwIfAborted()
    if (stamp(await lstat(path, { bigint: true })) !== before) throw new Error(UNVERIFIED)
    if (checked.size >= 64) checked.clear()
    checked.set(path, before)
    return false
  } finally {
    await file.close()
  }
}

export async function assertNoRememberedGrants(folder: string, env: NodeJS.ProcessEnv, signal: AbortSignal, sessionId?: string): Promise<void> {
  try {
    const saved = await hasProjectGrants(folder, env, signal) ||
      (sessionId !== undefined && await hasSessionGrants(await eventFile(sessionId, copilotHome(env)), signal))
    if (saved) throw new Error(SAVED_APPROVALS)
  } catch (err) {
    signal.throwIfAborted()
    if (err instanceof Error && (err.message === SAVED_APPROVALS || err.message.startsWith('This Copilot session'))) throw err
    throw new Error(UNVERIFIED)
  }
}

export async function assertLocalSession(env: NodeJS.ProcessEnv, sessionId: string): Promise<void> {
  const file = await openRegular(await eventFile(sessionId, copilotHome(env)))
  if (!file) throw new Error('This Copilot session has no local record to open in Terminal.')
  await file.close()
}
