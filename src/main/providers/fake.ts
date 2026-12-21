import type { OutgoingMessage } from './types'
import { EventHub } from './common'
import type { AdapterHold, NormalizedEvent, ProviderAdapter, ProviderHistory, ReattachResult, RequestAnswer, RunConfig, StopOutcome, TerminalLaunch } from './types'
import { withCommand, withImages, type StoredAttachment, type UserMessage } from '../../shared/attachments'
import type { ReportedCommand, SlashCall } from '../../shared/commands'
import type { Provider } from '../../shared/types'

export type FakeCall =
  | { method: 'start'; cfg: RunConfig; firstMessage: string; images?: readonly StoredAttachment[]; command?: SlashCall; mentions?: string[] }
  | { method: 'send'; runId: string; text: string; images?: readonly StoredAttachment[]; command?: SlashCall; mentions?: string[] }
  | { method: 'resume'; cfg: RunConfig & { nativeRef: string } }
  | { method: 'interrupt'; runId: string; loopCfg?: RunConfig & { nativeRef: string } }
  | { method: 'answer'; runId: string; providerRequestId: string; answer: RequestAnswer }
  | { method: 'stop'; runId: string }
  | { method: 'readHistory'; nativeRef: string }

/** In-memory adapter for tests: records every call and lets a test emit NormalizedEvents. */
export class FakeAdapter implements ProviderAdapter {
  readonly calls: FakeCall[] = []
  /** Runs inside start() after run.started is emitted, before start resolves (awaited). */
  beforeStartResolves?: (cfg: RunConfig) => void | Promise<void>
  /** Runs inside resume(), before it does anything (awaited). */
  beforeResume?: (cfg: RunConfig & { nativeRef: string }) => void | Promise<void>
  /** When set, the supervisor checks a message's command with it before recording anything (ProviderAdapter.checkMessage). */
  checkMessage?: (message: UserMessage) => void
  /** When set, the supervisor checks a new run's model with it before writing the run (ProviderAdapter.checkModel). */
  checkModel?: (model: string) => Promise<void>
  checkLaunch?: (requiredCommands: readonly string[]) => Promise<void>
  /** When set, start() rejects with this error instead of emitting anything. */
  startError?: Error
  /** When set, send() rejects with this error. */
  sendError?: Error
  /** When set, answer() rejects with this error. */
  answerError?: Error
  /** When set, the supervisor tells it speed changes (ProviderAdapter.setFast). */
  setFast?: (runId: string, fast: boolean) => void
  reportedFast?: (runId: string) => boolean | undefined
  /** When set, the supervisor tells it effort changes (ProviderAdapter.setEffort). */
  setEffort?: (runId: string, effort: string | null) => void | Promise<void>
  /** When set, the supervisor tells it model switches (ProviderAdapter.setModel). */
  setModel?: (runId: string, model: string) => void | Promise<void>
  /** When set, the supervisor tells it a run's extra folders changed (ProviderAdapter.foldersChanged). */
  foldersChanged?: (runId: string, extraFolders: string[]) => void
  /** When set, the live process's command list (ProviderAdapter.commands). */
  commands?: (runId: string) => Promise<ReportedCommand[] | null>
  /** When set, a command list without a live session (ProviderAdapter.folderCommands). */
  folderCommands?: (folder: string) => Promise<ReportedCommand[]>
  /**
   * Recorded history by nativeRef for readHistory(); a missing ref reads as no record (null). Precision defaults to
   * 'ms'.
   */
  readonly history = new Map<string, (Omit<ProviderHistory, 'precision'> & Partial<Pick<ProviderHistory, 'precision'>>) | null>()
  /** When set, readHistory() rejects with this error. */
  historyError?: Error
  /** When set, whether the provider created a session (ProviderAdapter.hasRecord); absent, every session exists. */
  hasRecord?: (nativeRef: string) => Promise<boolean>
  /** Set to give the fake a reattach; absent, like an adapter whose processes end with Orbit. */
  reattach?: (cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal) => Promise<ReattachResult>
  /** Runs inside interrupt(), before it resolves. */
  onInterrupt?: (runId: string) => void
  /** Runs inside interrupt(), after onInterrupt, before it resolves (awaited). */
  beforeInterruptResolves?: (runId: string) => Promise<void>
  /** What interrupt() resolves to: what the Stop left, or a bare shortfall (the run's error); absent: nothing. */
  interruptOutcome?: StopOutcome | string | undefined
  /** The signal of each run's last start, send or resume (the supervisor aborts it when a Stop begins). */
  readonly signals = new Map<string, AbortSignal | undefined>()
  /** Run ids that currently hold a live session. */
  readonly live = new Set<string>()
  /** When each run's last live session ended (hold's goneAt). */
  readonly goneAt = new Map<string, number>()
  /** How many live sessions were ever created (start, or resume without one). */
  sessionsCreated = 0
  /** Set false to simulate an adapter that does not emit run.started. */
  emitRunStarted = true
  private hub = new EventHub()

  constructor(readonly provider: Provider = 'claude') {}

  callsOf<M extends FakeCall['method']>(method: M): Extract<FakeCall, { method: M }>[] {
    return this.calls.filter((c): c is Extract<FakeCall, { method: M }> => c.method === method)
  }

  emit(runId: string, e: NormalizedEvent): void {
    this.hub.emit(runId, e)
  }

  async start(cfg: RunConfig, firstMessage: OutgoingMessage, signal?: AbortSignal): Promise<{ nativeRef: string }> {
    this.signals.set(cfg.runId, signal)
    this.calls.push({ method: 'start', cfg, firstMessage: firstMessage.text, ...withImages(firstMessage.images), ...withCommand(firstMessage) })
    if (this.startError) throw this.startError
    firstMessage.beforeCreate?.()
    firstMessage.beforeWrite?.()
    const nativeRef = `fake-${cfg.runId}`
    this.live.add(cfg.runId)
    this.sessionsCreated++
    if (this.emitRunStarted) this.emit(cfg.runId, { type: 'run.started', nativeRef })
    await this.beforeStartResolves?.(cfg)
    return { nativeRef }
  }

  async send(runId: string, message: OutgoingMessage, signal?: AbortSignal): Promise<void> {
    this.signals.set(runId, signal)
    message.beforeWrite?.()
    this.calls.push({ method: 'send', runId, text: message.text, ...withImages(message.images), ...withCommand(message) })
    if (this.sendError) throw this.sendError
    // Like the real adapters: sending needs a live session from start() or resume().
    if (!this.live.has(runId)) throw new Error(`No live fake session for run ${runId}`)
  }

  async resume(cfg: RunConfig & { nativeRef: string }, signal?: AbortSignal): Promise<void> {
    this.signals.set(cfg.runId, signal)
    this.calls.push({ method: 'resume', cfg })
    await this.beforeResume?.(cfg)
    if (this.live.has(cfg.runId)) return // idempotent by contract
    this.live.add(cfg.runId)
    this.sessionsCreated++
  }

  async interrupt(runId: string, loopCfg?: RunConfig & { nativeRef: string }): Promise<StopOutcome | string | void> {
    this.calls.push({ method: 'interrupt', runId, ...(loopCfg ? { loopCfg } : {}) })
    this.onInterrupt?.(runId)
    if (this.beforeInterruptResolves) await this.beforeInterruptResolves(runId)
    return this.interruptOutcome
  }

  async answer(runId: string, providerRequestId: string, answer: RequestAnswer): Promise<void> {
    this.calls.push({ method: 'answer', runId, providerRequestId, answer })
    if (this.answerError) throw this.answerError
  }

  async stop(runId: string): Promise<void> {
    this.calls.push({ method: 'stop', runId })
    if (this.live.delete(runId)) this.goneAt.set(runId, Date.now())
  }

  /** Runs whose live session was asked to stop once idle (releaseWhenIdle). */
  readonly releasing = new Set<string>()

  releaseWhenIdle(runId: string): void {
    if (this.live.has(runId)) this.releasing.add(runId)
  }

  async readHistory(nativeRef: string, _signal?: AbortSignal): Promise<ProviderHistory | null> {
    this.calls.push({ method: 'readHistory', nativeRef })
    if (this.historyError) throw this.historyError
    const recorded = this.history.get(nativeRef)
    return recorded ? { precision: 'ms', ...recorded } : null
  }

  hold(runId: string): AdapterHold {
    return { live: this.runsAgent(runId), goneAt: this.goneAt.get(runId) ?? null }
  }

  runsAgent(runId: string): boolean {
    return this.live.has(runId)
  }

  /** Set true for a provider whose TUI shares the session (ProviderAdapter.terminalShares). */
  terminalShares?: boolean
  /** Runs inside stepAside(), before it resolves (awaited); one that waits must stop on the signal, as an adapter does. */
  beforeStepAside?: (runId: string, signal?: AbortSignal) => void | Promise<void>
  /** Runs whose session Orbit's terminal took (stepAside). */
  readonly steppedAside: string[] = []

  async stepAside(runId: string, signal?: AbortSignal): Promise<void> {
    await this.beforeStepAside?.(runId, signal)
    this.steppedAside.push(runId)
    if (this.live.delete(runId)) this.goneAt.set(runId, Date.now())
  }

  /** Runs inside terminalLaunch(), before it resolves (awaited). */
  beforeTerminalLaunch?: () => void | Promise<void>
  /** Each launch's nativeRef, each one ended (terminalEnded), and each whose own setup ended (its `end`), in order. */
  readonly terminalsLaunched: string[] = []
  readonly terminalsEnded: string[] = []
  readonly launchesEnded: string[] = []

  async terminalLaunch(cfg: RunConfig & { nativeRef: string }): Promise<TerminalLaunch> {
    await this.beforeTerminalLaunch?.()
    this.terminalsLaunched.push(cfg.nativeRef)
    return { file: `/fake/${this.provider}`, args: ['resume', cfg.nativeRef], env: { FAKE: '1' }, end: () => void this.launchesEnded.push(cfg.nativeRef) }
  }

  terminalEnded(nativeRef: string): void {
    this.terminalsEnded.push(nativeRef)
  }

  onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void {
    return this.hub.onEvent(cb)
  }
}
