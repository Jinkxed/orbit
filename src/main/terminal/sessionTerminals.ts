/**
 * A session's terminals as the thread view's panel opens them: its shell, Chad's own login shell in the session's
 * folder, and its agent, the provider's TUI on the session (RunSupervisor.openTerminal). Each is keyed by the session's
 * terminalKey.
 */
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { TERMINAL_NO_AGENT, TERMINAL_NOT_LOCAL, terminalKey, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import type { SessionRef } from '../../shared/thread'
import { agentTerminalRefusal, resolveSession, sessionFolder, TERMINAL_HELD_ELSEWHERE } from '../sessions'
import { loginShell } from '../shell'
import { externalSessionOfRun } from '../store/external'
import { assertFolder, type RunSupervisor } from '../supervisor'
import { ptyEnv } from './env'
import type { TerminalManager, TerminalSpec } from './manager'

/** Why a Claude session's TUI did not open: the registry could not be read, so another process may hold it. */
export const TERMINAL_HOLDER_UNKNOWN = "Orbit could not check whether another process has this session open, so the terminal did not open. Try again"

export interface SessionTerminalsDeps {
  db: DatabaseSync
  supervisor: Pick<RunSupervisor, 'openTerminal' | 'releaseTerminal'>
  terminals: TerminalManager
  /**
   * Whether a live process outside Orbit holds a Claude session, read from the registry now: false when none does, null
   * when it could not be read. Absent: only the last stored reading is checked.
   */
  liveHolder?: (nativeRef: string, desktopSessionId: string | null) => Promise<unknown>
}

export class SessionTerminals {
  constructor(private readonly deps: SessionTerminalsDeps) {}

  /** The session's terminals now. */
  list(ref: SessionRef): TerminalInfo[] {
    return this.deps.terminals.list(this.keyOf(ref))
  }

  /**
   * Opens the session's terminal of `kind`, or returns the one that runs. The shell is Chad's login shell (fish too) as
   * a login shell, as Terminal.app starts one, in the session's folder. An agent terminal needs a run with a session:
   * the supervisor checks it may open and readies it (Orbit's own process stepping aside where only one may write),
   * and the session goes back to Orbit when the TUI ends, or at once when it cannot start here.
   */
  async open(ref: SessionRef, kind: TerminalKind, size: { cols: number; rows: number }): Promise<TerminalInfo> {
    const { db, terminals, supervisor, liveHolder } = this.deps
    const key = this.keyOf(ref)
    const running = terminals.find(key, kind)
    if (running?.running) return running
    if (kind === 'shell') {
      const spec: TerminalSpec = { file: loginShell(false), args: ['-l'], cwd: sessionFolder(this.deps, ref), env: ptyEnv(process.env) }
      return terminals.open(key, kind, spec, size)
    }
    const resolved = resolveSession(db, ref)
    if (!('run' in resolved)) throw new Error(TERMINAL_NO_AGENT)
    const { run } = resolved
    if (!PROVIDER_TRAITS[run.provider].local) throw new Error(TERMINAL_NOT_LOCAL)
    const filed = externalSessionOfRun(db, run.id)
    const refused = agentTerminalRefusal(filed)
    if (refused) throw new Error(refused)
    // The stored reading can be a scan old: a Claude terminal opened since, writing nothing yet, shows only in a read now.
    if (run.provider === 'claude' && run.nativeRef && liveHolder) {
      const holder = await liveHolder(run.nativeRef, filed?.desktopSessionId ?? null)
      if (holder === null) throw new Error(TERMINAL_HOLDER_UNKNOWN)
      if (holder !== false) throw new Error(TERMINAL_HELD_ELSEWHERE)
    }
    assertFolder(run.folder)
    const launch = await supervisor.openTerminal(run.id)
    const release = () => void supervisor.releaseTerminal(run.id).catch((err: unknown) => console.warn(`[orbit] letting run ${run.id}'s terminal go failed: ${errorMessage(err)}`))
    try {
      return terminals.open(key, kind, { file: launch.file, args: launch.args, cwd: run.folder, env: ptyEnv(launch.env) }, size, release)
    } catch (err) {
      release()
      throw err
    }
  }

  /** The session's terminal key: its run's once it has one, which stays as the run gets its provider session. */
  private keyOf(ref: SessionRef): string {
    const resolved = resolveSession(this.deps.db, ref)
    return 'run' in resolved ? terminalKey(resolved.run.id, ref) : terminalKey(null, ref)
  }
}
