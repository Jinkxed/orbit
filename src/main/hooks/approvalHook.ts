import { readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import forwarder from '../../../resources/hooks/orbit-approval-forwarder.pl?raw'
import { APPROVAL_HOOK_KEYS, type ApprovalHookInfo, type ApprovalHookState, type HookProvider } from '../../shared/approvalHook'
import { CLAUDE_APPROVAL_WAIT_S, CODEX_APPROVAL_WAIT_S, HOOK_TIMEOUT_MARGIN_S } from '../../shared/outsideApproval'
import { homeRelative } from '../../shared/outside'
import { writeFileAtomic } from '../fsAtomic'
import { isMissing } from '../fsErrors'
import { approvalSocketPath, claudeSignalsDir, hooksDir } from '../paths'
import { setSetting } from '../store/settings'
import { approvalHookStatus, claudeSettingsPath, ensureApprovalHook, forwarderCommand, removeApprovalHook } from './claudeSettings'
import { codexConfigPath, codexHookStatus, codexHooksPath, ensureCodexHook, removeCodexHook } from './codexHooks'

/**
 * Where the approval hooks' scripts live, where the signal markers go, the socket the forwarder reaches Orbit on,
 * and the provider files they are installed in.
 */
export interface ApprovalHookPaths {
  signalsDir: string
  settingsPath: string
  forwarderPath: string
  socketPath: string
  codexHooksPath: string
  codexConfigPath: string
}

/**
 * Whether this launch installs into (or removes from) the providers' user hook settings, and answers on the approval
 * socket: only a launch on the real data root, neither a smoke launch (ORBIT_SMOKE, which picks a temp ORBIT_HOME
 * itself) nor one with ORBIT_HOME overridden (every test and acceptance launch), so none of them can touch the real
 * settings files.
 */
export function managesUserHooks(env: NodeJS.ProcessEnv): boolean {
  return !env['ORBIT_HOME'] && env['ORBIT_SMOKE'] !== '1'
}

/** The real paths: scripts under ORBIT_HOME/hooks, markers under ORBIT_HOME/signals/claude, the providers' user files. */
export function approvalHookPaths(env: NodeJS.ProcessEnv = process.env): ApprovalHookPaths {
  return {
    signalsDir: claudeSignalsDir(),
    settingsPath: claudeSettingsPath(env),
    forwarderPath: join(hooksDir(), 'orbit-approval-forwarder.pl'),
    socketPath: approvalSocketPath(),
    codexHooksPath: codexHooksPath(env),
    codexConfigPath: codexConfigPath(env),
  }
}

/** The forwarder's PermissionRequest command for a provider, and its hook timeout (a little past its own wait). */
export const answerHook = (paths: ApprovalHookPaths, provider: HookProvider) => {
  const wait = provider === 'claude' ? CLAUDE_APPROVAL_WAIT_S : CODEX_APPROVAL_WAIT_S
  return { command: forwarderCommand(paths.forwarderPath, paths.socketPath, provider, { approve: wait }), timeout: wait + HOOK_TIMEOUT_MARGIN_S }
}

/** Where Orbit's older signal script was written; removed on apply, since the forwarder now covers its event. */
const legacyScript = (paths: ApprovalHookPaths): string => join(dirname(paths.forwarderPath), 'claude-approval-signal.sh')

/** One provider's hook: the file it lives in, and how Orbit installs, removes and reads its entries there. */
interface ProviderHook {
  file(paths: ApprovalHookPaths): string
  install(paths: ApprovalHookPaths): Promise<ApprovalHookState>
  remove(paths: ApprovalHookPaths): Promise<ApprovalHookState>
  status(paths: ApprovalHookPaths): Promise<ApprovalHookState>
}

const codexOpts = (paths: ApprovalHookPaths) => ({
  hooksPath: paths.codexHooksPath,
  configPath: paths.codexConfigPath,
  trustPath: join(dirname(paths.forwarderPath), 'codex-trust.json'),
})

const HOOKS: Record<HookProvider, ProviderHook> = {
  // Claude: the forwarder for both its Notification (a wait on Chad) and PermissionRequest, in the user's settings.
  claude: {
    file: (paths) => paths.settingsPath,
    install: (paths) =>
      ensureApprovalHook({
        settingsPath: paths.settingsPath,
        notify: forwarderCommand(paths.forwarderPath, paths.socketPath, 'claude', { notify: paths.signalsDir }),
        answer: answerHook(paths, 'claude'),
      }),
    remove: (paths) => removeApprovalHook({ settingsPath: paths.settingsPath }),
    status: (paths) => approvalHookStatus({ settingsPath: paths.settingsPath }),
  },
  // Codex: Orbit's PermissionRequest forwarder in Codex's user hooks file; 'needs_trust' until Codex records trust.
  codex: {
    file: (paths) => paths.codexHooksPath,
    install: (paths) => ensureCodexHook({ ...codexOpts(paths), ...answerHook(paths, 'codex') }),
    remove: (paths) => removeCodexHook(codexOpts(paths)),
    status: (paths) => codexHookStatus(codexOpts(paths)),
  },
}

const info = (path: string, state: ApprovalHookState): ApprovalHookInfo => ({ state, path: homeRelative(path, homedir()) })

/** Writes a script (0755) only when its content or mode differs, so an unchanged script keeps its file. */
async function writeScript(path: string, content: string): Promise<void> {
  try {
    const [text, st] = await Promise.all([readFile(path, 'utf8'), stat(path)])
    if (text === content && (st.mode & 0o777) === 0o755) return
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  await writeFileAtomic(path, content, 0o755)
}

/** One apply at a time: the launch applies and a quick toggle all read, change and write the same files. */
let applying: Promise<unknown> = Promise.resolve()

/**
 * Applies a provider's approval hook: writes the forwarder its entries run (when changed), then installs Orbit's entries
 * when on, or removes them when off. Returns the hook as it now is ('unreadable' when the file could not be read and
 * was left alone).
 */
export function applyApprovalHook(provider: HookProvider, on: boolean, paths: ApprovalHookPaths): Promise<ApprovalHookInfo> {
  const hook = HOOKS[provider]
  const run = applying.then(async () => {
    await writeScript(paths.forwarderPath, forwarder)
    await rm(legacyScript(paths), { force: true })
    return info(hook.file(paths), await (on ? hook.install(paths) : hook.remove(paths)))
  })
  applying = run.catch(() => undefined)
  return run
}

/**
 * The Settings toggle: applies the hook first and saves its setting only when that worked. Without paths (a launch
 * that does not manage the hooks) it only saves the setting and returns null.
 */
export async function setApprovalHook(db: DatabaseSync, provider: HookProvider, on: boolean, paths: ApprovalHookPaths | null): Promise<ApprovalHookInfo | null> {
  const result = paths ? await applyApprovalHook(provider, on, paths) : null
  setSetting(db, APPROVAL_HOOK_KEYS[provider], on ? 'on' : 'off')
  return result
}

/** A provider's hook state for the Settings page, read only, with its file shown under ~ when it is in home. */
export async function approvalHookInfo(provider: HookProvider, paths: ApprovalHookPaths): Promise<ApprovalHookInfo> {
  const hook = HOOKS[provider]
  return info(hook.file(paths), await hook.status(paths))
}
