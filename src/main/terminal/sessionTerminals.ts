/**
 * A session's terminals as the thread view's panel opens them: its shell, Chad's own login shell in the session's
 * folder, and its agent, the provider's TUI on the session (RunSupervisor.openTerminal). Each is keyed by the session's
 * terminalKey.
 */
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { TERMINAL_CANCELLED, TERMINAL_NO_AGENT, TERMINAL_NOT_LOCAL, terminalKey, type TerminalInfo, type TerminalKind } from '../../shared/terminal'
import type { SessionRef } from '../../shared/thread'
import type { Run } from '../../shared/types'
import { claudeSessionEnv, resolveClaudeBin } from '../providers/claude/binary'
import { type LiveSessions, agentTerminalRefusal, resolveSession, sessionFolder, TERMINAL_HELD_ELSEWHERE } from '../sessions'
import { codexBinPath } from '../providers/codex/binary'
import { CODEX_MOVED, type SharedCodex } from '../providers/codex/sharedTerminal'
import { loginShell } from '../shell'
import { externalSessionOfRun } from '../store/external'
import { assertFolder, type RunSupervisor } from '../supervisor'
import { stoppableByKey } from '../serial'
import { unlessAborted } from '../timeout'
import { ptyEnv } from './env'
import type { TerminalManager, TerminalSpec } from './manager'
import { launchDirectory } from '../tickets/policy'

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
  liveHolder?: LiveSessions['holderNow']
  codexTerminal?: Pick<SharedCodex, 'socket' | 'state'>
}

export class SessionTerminals {
  /** Agent terminals still starting, by terminal key: an open meanwhile joins the start, and cancel stops it. */
  private readonly starting = stoppableByKey<string>()

  constructor(private readonly deps: SessionTerminalsDeps) {}

  get busy(): boolean {
    return this.starting.busy
  }

  /** The session's terminals now. */
  list(ref: SessionRef): TerminalInfo[] {
    return this.deps.terminals.list(this.keyOf(ref))
  }

  /**
   * Opens the session's terminal of `kind`, or returns the one that runs. The shell is Chad's login shell (fish too) as
   * a login shell, as Terminal.app starts one, in the session's folder. An agent terminal needs a run with a session:
   * the supervisor checks it may open and readies it (Orbit's own process stepping aside where only one may write),
   * and the session goes back to Orbit when the TUI ends, or at once when it cannot start here or its start is cancelled
   * (cancel). An open while the agent's start is under way joins it.
   */
  async open(ref: SessionRef, kind: TerminalKind, size: { cols: number; rows: number }): Promise<TerminalInfo> {
    const { db, terminals } = this.deps
    const resolved = resolveSession(db, ref)
    const run = 'run' in resolved ? resolved.run : null
    const key = terminalKey(run?.id ?? null, ref)
    const running = terminals.find(key, kind)
    if (running?.running) return running
    if (kind === 'shell') {
      // With the artifact tools on, as for the session's `!` commands (claudeSessionEnv).
      const spec: TerminalSpec = { file: loginShell(false), args: ['-l'], cwd: sessionFolder(this.deps, ref), env: ptyEnv(claudeSessionEnv()) }
      return terminals.open(key, kind, spec, size)
    }
    return this.starting.run(`${key}:${kind}`, async (signal) => {
      try {
        if (kind === 'attach') {
          const target = 'run' in resolved ? resolved.run : resolved.outside
          if (target.provider === 'codex' && target.nativeRef && this.deps.codexTerminal) {
            const socket = await unlessAborted(this.deps.codexTerminal.socket(target.nativeRef), signal)
            if (!socket) throw new Error(CODEX_MOVED)
            return terminals.open(key, kind, {
              file: codexBinPath(), args: ['resume', target.nativeRef, '--remote', `unix://${socket}`],
              cwd: sessionFolder(this.deps, ref), env: ptyEnv(process.env),
            }, size)
          }
          if (target.provider !== 'claude' || !target.nativeRef) throw new Error(TERMINAL_NO_AGENT)
          if (!this.deps.liveHolder) throw new Error(TERMINAL_HOLDER_UNKNOWN)
          const file = await resolveClaudeBin()
          const holder = await unlessAborted(this.deps.liveHolder(target.nativeRef, null), signal)
          if (holder === null) throw new Error(TERMINAL_HOLDER_UNKNOWN)
          if (!holder || !holder.jobId) throw new Error('Claude is no longer sharing this session. Refresh the thread and try again.')
          const cwd = sessionFolder(this.deps, ref)
          return terminals.open(key, kind, { file, args: ['attach', holder.jobId], cwd, env: ptyEnv(claudeSessionEnv()) }, size)
        }
        if (!run) throw new Error(TERMINAL_NO_AGENT)
        return await this.openAgent(run, key, size, signal)
      } catch (err) {
        // However the step it was on ended once stopped, a cancelled start says it was cancelled.
        throw signal.aborted ? new Error(TERMINAL_CANCELLED) : err
      }
    })
  }

  /**
   * Cancels the session's agent terminal while it is starting: its start rejects with TERMINAL_CANCELLED at once, and
   * the session stays (or goes back to being) Orbit's. A no-op when none is starting (a shell starts at once).
   */
  cancel(ref: SessionRef): void {
    const key = this.keyOf(ref)
    this.starting.stop(`${key}:agent`)
    this.starting.stop(`${key}:attach`)
  }

  private async openAgent(run: Run, key: string, size: { cols: number; rows: number }, signal: AbortSignal): Promise<TerminalInfo> {
    const { db, terminals, supervisor, liveHolder } = this.deps
    if (!PROVIDER_TRAITS[run.provider].local) throw new Error(TERMINAL_NOT_LOCAL)
    const filed = externalSessionOfRun(db, run.id)
    if (run.provider === 'codex' && run.nativeRef && this.deps.codexTerminal &&
        await unlessAborted(this.deps.codexTerminal.state(run.nativeRef), signal)) throw new Error(CODEX_MOVED)
    const refused = agentTerminalRefusal(filed)
    if (refused) throw new Error(refused)
    // The stored reading can be a scan old: a Claude terminal opened since, writing nothing yet, shows only in a read now.
    if (run.provider === 'claude' && run.nativeRef && liveHolder) {
      const holder = await unlessAborted(liveHolder(run.nativeRef, filed?.desktopSessionId ?? null), signal)
      if (holder === null) throw new Error(TERMINAL_HOLDER_UNKNOWN)
      if (holder !== false) throw new Error(TERMINAL_HELD_ELSEWHERE)
    }
    const directory = assertFolder(run.folder)
    const launch = await supervisor.openTerminal(run.id, signal)
    // The launch's own setup (Codex's relay) ends with the terminal, then the session goes back to Orbit.
    const release = () => {
      launch.end?.()
      void supervisor.releaseTerminal(run.id).catch((err: unknown) => console.warn(`[orbit] letting run ${run.id}'s terminal go failed: ${errorMessage(err)}`))
    }
    try {
      // Cancelled as the launch came back: the session it took goes back to Orbit.
      signal.throwIfAborted()
      const cwdId = launchDirectory(db, run.id) ?? directory
      return terminals.open(key, 'agent', { file: launch.file, args: launch.args, cwd: run.folder, cwdId, env: ptyEnv(launch.env) }, size, release)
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
