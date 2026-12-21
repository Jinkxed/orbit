import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalHookState } from '../../shared/approvalHook'
import { isRecord } from '../../shared/guards'
import { writeFileAtomic } from '../fsAtomic'
import { isMissing } from '../fsErrors'
import { ORBIT_HOOK_TAG } from './claudeSettings'
import { entriesOf, hasTag, readHooksFile, setTagged, writeHooksFile } from './jsonHooks'

/** Codex's home: $CODEX_HOME, else ~/.codex. */
export const codexHome = (env: NodeJS.ProcessEnv = process.env): string => env['CODEX_HOME'] || join(homedir(), '.codex')

/** Codex's user-level hooks file, which it loads for every session the app or CLI runs. */
export const codexHooksPath = (env: NodeJS.ProcessEnv = process.env): string => join(codexHome(env), 'hooks.json')

/** Codex's config, where it records which hook definitions Chad trusted ([hooks.state."<file>:<event>:<group>:<hook>"]). */
export const codexConfigPath = (env: NodeJS.ProcessEnv = process.env): string => join(codexHome(env), 'config.toml')

export interface CodexHookOpts {
  hooksPath: string
  configPath: string
  /** Orbit's own note of which entry Codex's trust was given for (TrustSeen), in Orbit's hooks folder. */
  trustPath: string
}

/**
 * What Orbit saw of Codex's trust for its entry. Codex hashes a normalized form of the definition Orbit cannot
 * reproduce, so a hash alone says nothing about which entry it was given for: the one at Orbit's slot may be trust for
 * an older entry, or another hook's that sat there. So Orbit notes, when it first sees its entry (`entry`, its JSON, at
 * trust key `key`), the hash already there (`before`, not trust for it), and counts as trust any other hash there
 * later. `epoch` is the trust epoch Orbit's entry carries (newTrustEpoch).
 */
interface TrustSeen {
  key: string
  entry: string
  epoch: string
  before: string | null
}

/**
 * A token Orbit appends to its forwarder command after the tag, inside the shell comment, so the forwarder never sees
 * it. Re-approving an unchanged definition gives Codex the same hash, which Orbit cannot tell from trust it never saw
 * given. So when Orbit adopts an entry it has no note for (the first run of this build, or an older Orbit's note), it
 * writes the entry once with a fresh epoch: Codex must trust the changed definition, and that trust is a new hash.
 */
const newTrustEpoch = (): string => `trust-${randomBytes(4).toString('hex')}`

const read = (opts: CodexHookOpts) => readHooksFile(opts.hooksPath, ['PermissionRequest'])

/** Orbit's entry in the file, with its group index; null when there is none. */
function orbitEntry(file: Parameters<typeof entriesOf>[0]): { index: number; entry: string } | null {
  const entries = entriesOf(file, 'PermissionRequest')
  const index = entries.findIndex((e) => hasTag(e, ORBIT_HOOK_TAG))
  return index === -1 ? null : { index, entry: JSON.stringify(entries[index]) }
}

/**
 * Installs Orbit's forwarder as exactly one `hooks.PermissionRequest` entry for every tool, after every other entry.
 * Idempotent: an unchanged file is not written, so the definition Codex trusted keeps its hash. A changed entry (the
 * socket moved with the data root, or a build with a changed forwarder, which the command carries whole) is one Codex
 * no longer runs until Chad trusts it again, and the status says so (trust). The command carries the trust epoch Orbit
 * noted, or a fresh one when it has no note (newTrustEpoch). Every other key and entry is kept as it was; a missing
 * file is created; a file that cannot be read is left untouched.
 */
export async function ensureCodexHook(opts: CodexHookOpts & { command: string; timeout: number }): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  const seen = await readTrustSeen(opts.trustPath)
  const epoch = seen?.epoch ?? newTrustEpoch()
  const command = `${opts.command} ${epoch}`
  if (setTagged(file, 'PermissionRequest', ORBIT_HOOK_TAG, { matcher: '*', hooks: [{ type: 'command', command, timeout: opts.timeout }] })) {
    await writeHooksFile(opts.hooksPath, file)
  }
  const now = orbitEntry(file)!
  return trust(opts, now.index, now.entry, seen, epoch)
}

/** Removes Orbit's forwarder entry and nothing else; a missing file stays missing. */
export async function removeCodexHook(opts: CodexHookOpts): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  if (setTagged(file, 'PermissionRequest', ORBIT_HOOK_TAG, null)) await writeHooksFile(opts.hooksPath, file)
  return 'absent'
}

/** Orbit's forwarder in Codex's hooks file now, read only, with whether Codex's trust covers it as it is. */
export async function codexHookStatus(opts: CodexHookOpts): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  const now = orbitEntry(file)
  if (!now) return 'absent'
  const seen = await readTrustSeen(opts.trustPath)
  return trust(opts, now.index, now.entry, seen, seen?.epoch ?? null)
}

/** The trust key Codex uses for group `index`'s only hook. */
const trustKey = (opts: CodexHookOpts, index: number): string => `${opts.hooksPath}:permission_request:${index}:0`

/** Codex's config text; null when it is missing, undefined when it cannot be read. */
async function readConfig(opts: CodexHookOpts): Promise<string | null | undefined> {
  try {
    return await readFile(opts.configPath, 'utf8')
  } catch (err) {
    return isMissing(err) ? null : undefined
  }
}

/**
 * 'installed' when Codex's config records trust for Orbit's entry (group `index`) that appeared after Orbit first saw
 * the entry as it is now (TrustSeen), or when the config cannot be read (trust unknown, nothing to say); 'needs_trust'
 * otherwise: no trust, or only a hash that was already there (trust for an older entry, or for another hook). An entry
 * Orbit has not seen yet (it just wrote it, or it changed) is noted with the hash there now and the trust epoch it
 * carries, and needs trust once. With no note and no epoch (a status read before this build first installed its
 * entry), nothing is noted: ensureCodexHook adopts the entry with a fresh epoch.
 */
async function trust(opts: CodexHookOpts, index: number, entry: string, seen: TrustSeen | null, epoch: string | null): Promise<ApprovalHookState> {
  const config = await readConfig(opts)
  if (config === undefined) return 'installed'
  const key = trustKey(opts, index)
  const hash = config === null ? null : trustedHash(config, key)
  if (seen?.key !== key || seen.entry !== entry) {
    if (epoch !== null) await writeFileAtomic(opts.trustPath, JSON.stringify({ key, entry, epoch, before: hash } satisfies TrustSeen), 0o600)
    return 'needs_trust'
  }
  // A hash other than the one there when Orbit saw this entry: Chad trusted it as it is now.
  return !hash || hash === seen.before ? 'needs_trust' : 'installed'
}

/** Orbit's note of its entry's trust; null when there is none, or one from an older Orbit (not this shape). */
async function readTrustSeen(path: string): Promise<TrustSeen | null> {
  const orNull = (v: unknown): v is string | null => v === null || typeof v === 'string'
  try {
    const p: unknown = JSON.parse(await readFile(path, 'utf8'))
    return isRecord(p) && typeof p['key'] === 'string' && typeof p['entry'] === 'string' && typeof p['epoch'] === 'string' && orNull(p['before'])
      ? { key: p['key'], entry: p['entry'], epoch: p['epoch'], before: p['before'] }
      : null
  } catch (err) {
    // Missing or not Orbit's JSON: nothing seen yet.
    if (isMissing(err) || err instanceof SyntaxError) return null
    throw err
  }
}

/** The `trusted_hash` config.toml records in the table `[hooks.state."<key>"]`; null when none. */
export function trustedHash(toml: string, key: string): string | null {
  const header = `[hooks.state.${JSON.stringify(key)}]`
  let inTable = false
  for (const raw of toml.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inTable = line === header
      continue
    }
    const m = inTable ? /^trusted_hash\s*=\s*"([^"]+)"/.exec(line) : null
    if (m) return m[1]!
  }
  return null
}
