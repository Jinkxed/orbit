import { join } from 'node:path'
import type { ApprovalHookState, HookProvider } from '../../shared/approvalHook'
import { claudeConfigDir } from '../providers/claude/configDir'
import { entriesOf, hasTag, readHooksFile, setTagged, writeHooksFile } from './jsonHooks'

/** The comment that marks Orbit's own hook entries (the forwarder, for both events), so Orbit touches only those. */
export const ORBIT_HOOK_TAG = '# orbit-approval-box'
/**
 * The tag of Orbit's older Notification entry (a separate signal script). It is moved out of the settings on every
 * apply, and removed with the rest when the hook is turned off.
 */
export const LEGACY_SIGNAL_TAG = '# orbit-approval-signal'
/** The Notification type Claude Code fires about 6 s into any tool approval wait. */
const MATCHER = 'permission_prompt'
/** Seconds Claude gives the Notification hook: it sends one line and ends, or writes one small file. */
const NOTIFY_TIMEOUT_S = 10
/** The hook events Orbit puts an entry in. */
const EVENTS = ['Notification', 'PermissionRequest'] as const

/** The user's Claude settings file: settings.json in claudeConfigDir ($CLAUDE_CONFIG_DIR, else ~/.claude). */
export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(claudeConfigDir(env), 'settings.json')
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * The forwarder's hook command: macOS's own perl runs the script with the socket, the provider, and either how long
 * to wait for Orbit's answer (a PermissionRequest) or where to leave a marker when Orbit cannot be reached (a
 * Notification). Paths are shell-quoted, and the command is tagged as Orbit's so Orbit finds only its own entries.
 */
export function forwarderCommand(scriptPath: string, socketPath: string, provider: HookProvider, mode: { approve: number } | { notify: string }): string {
  const tail = 'approve' in mode ? `approve ${mode.approve}` : `notify ${shellQuote(mode.notify)}`
  return `/usr/bin/perl ${shellQuote(scriptPath)} ${shellQuote(socketPath)} ${provider} ${tail} ${ORBIT_HOOK_TAG}`
}

interface Opts {
  settingsPath: string
}

/** The two entries Orbit installs, each running the forwarder: its Notification and its PermissionRequest command. */
export interface ClaudeHookCommands {
  notify: string
  answer: { command: string; timeout: number }
}

const read = (opts: Opts) => readHooksFile(opts.settingsPath, EVENTS)

/**
 * Installs Orbit's hooks: exactly one `hooks.Notification` entry matching permission_prompt and exactly one
 * `hooks.PermissionRequest` entry for every tool, both running the forwarder, each after every other entry of its
 * event; Orbit's older signal entry is moved out. Idempotent (an unchanged file is not written); an Orbit entry with
 * an older command is replaced; every other key and entry is kept as it was. A missing file is created; a file that
 * cannot be read is left untouched ('unreadable').
 */
export async function ensureApprovalHook(opts: Opts & ClaudeHookCommands): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  const changed = [
    setTagged(file, 'Notification', LEGACY_SIGNAL_TAG, null),
    setTagged(file, 'Notification', ORBIT_HOOK_TAG, { matcher: MATCHER, hooks: [{ type: 'command', command: opts.notify, timeout: NOTIFY_TIMEOUT_S }] }),
    setTagged(file, 'PermissionRequest', ORBIT_HOOK_TAG, { matcher: '*', hooks: [{ type: 'command', command: opts.answer.command, timeout: opts.answer.timeout }] }),
  ]
  if (changed.some(Boolean)) await writeHooksFile(opts.settingsPath, file)
  return 'installed'
}

/** Removes Orbit's hook entries (the older signal entry too) and nothing else; a missing file stays missing. */
export async function removeApprovalHook(opts: Opts): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  const changed = [
    setTagged(file, 'Notification', LEGACY_SIGNAL_TAG, null),
    setTagged(file, 'Notification', ORBIT_HOOK_TAG, null),
    setTagged(file, 'PermissionRequest', ORBIT_HOOK_TAG, null),
  ]
  if (changed.some(Boolean)) await writeHooksFile(opts.settingsPath, file)
  return 'absent'
}

/** Whether Orbit's hooks are in the settings file now, read only: both of its entries. */
export async function approvalHookStatus(opts: Opts): Promise<ApprovalHookState> {
  const file = await read(opts)
  if (!file) return 'unreadable'
  return EVENTS.every((e) => entriesOf(file, e).some((x) => hasTag(x, ORBIT_HOOK_TAG))) ? 'installed' : 'absent'
}
