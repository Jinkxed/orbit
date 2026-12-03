import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentsTitle, withImages, type UserMessage } from '../shared/attachments'
import { errorMessage } from '../shared/errors'
import { DEFAULT_MODEL, speedChangeable, supportsFast } from '../shared/models'
import { isActive, isTerminal } from '../shared/status'
import type { AnswerResult, HandoffRequest, PermissionProfile, Provider, RecoveryRecord, Run, RunStatus } from '../shared/types'
import { contextItems, renderContext } from '../shared/handoffText'
import { continueBlock, isObserved, OUTSIDE_PLACE, UNKNOWN_MODEL } from '../shared/outside'
import { CLOSED_WHILE_ACTIVE, START_NEW_RUN } from '../shared/runs'
import { packetForSend, sourceRun } from './context/packet'
import { RequestGoneError, WriterHeldError } from './providers/types'
import type { NormalizedEvent, ProviderAdapter, ProviderHistory, RequestAnswer, RunConfig, StoredTurn } from './providers/types'
import { applyRecord, UNKNOWN_HOLD, type OrbitHold } from './outside/observe'
import { readHistoryCapped, reconcileRun, type Reconciled } from './recovery'
import { clearDrivenJobs, markDriven, unmarkDriven } from './store/external'
import { getSetting, setSetting } from './store/settings'
import {
  answerPending,
  appendEvent,
  closePendingByProviderId,
  createStepAndRun,
  expirePending,
  expirePendingById,
  getPending,
  getRun,
  lastEventSeq,
  latestRunFolder,
  lastRecoveryRecord,
  lastUserEvent,
  lastUserTurn,
  markRecoveryChecked,
  openDelivery,
  openPending,
  reopenPending,
  runsToReconcile,
  setNativeRef,
  setRunFast,
  setRunModel,
  setRunStatus,
  touch,
} from './store/runs'
import { transaction } from './store/db'
import { getGoalMeta } from './store/goals'
import { saveHandoff } from './store/handoffs'

export interface StartOptions {
  action?: string | null
  model?: string
  effort?: string | null
  /** Fast mode; refused on a model that does not offer it. */
  fast?: boolean
  permissionProfile?: PermissionProfile
  /** Where it works. Required for a goal-less run (absolute, and it must exist); a goal's run defaults to its last folder. */
  folder?: string
  /** Start with the previewed handoff packet as the first message, recorded against the source run's step. */
  handoff?: HandoffRequest
  /** The full text the agent receives, used instead of the instruction (the instruction stays the step's). */
  firstMessage?: string
  /** The step this one continues from, when not a handoff's. */
  parentStepId?: string
  /**
   * The session this run starts as a native fork of (its history carried into a new session id), so the original's
   * record is never written. Only a session of the run's own provider forks. Recorded on the run's first message;
   * later resumes use the run's own session.
   */
  forkFrom?: { provider: Provider; nativeRef: string }
  /** The session it was started under, as provider:native_ref, written with the run (runs.parent_ref). */
  parentRef?: string
  /** A run id chosen ahead, so a folder named after it can exist before the run starts. */
  runId?: string
  /**
   * Runs inside the transaction that creates the step and run, before anything starts; a throw rolls the step back
   * and rejects the start. For rows that must exist exactly when the run does.
   */
  onCreated?: (run: Run) => void
}

/** A run's folder can be moved or deleted between runs; say so instead of surfacing a raw spawn ENOENT. */
export function assertFolder(folder: string): void {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Folder not found: ${folder}`)
}

/**
 * Observers told about a run after its writes commit. They must only queue work (never block or throw); the
 * supervisor also guards each call so an observer can never break a run.
 */
export interface RunHooks {
  onRunStarted?(run: Run): void
  /**
   * A turn ended in any way (the run was active and no longer is): completed, failed, interrupted, or interrupted
   * by a restart. `uptoSeq` is the run's last event sequence when it ended: later events are not this turn's.
   */
  onTurnEnded?(run: Run, uptoSeq: number): void
  /** A live turn completed (once per turn; a repeated turn.completed does not fire it again). Follows onTurnEnded. */
  onTurnCompleted?(run: Run, uptoSeq: number): void
  /** The run's board card moved to a new key with its group and pin: its native ref arrived or changed. */
  onCardMoved?(run: Run): void
}

/**
 * Several observers as one: each hook is called in order, and one that throws is logged without keeping the rest
 * from being told.
 */
export function combineHooks(...hooks: RunHooks[]): RunHooks {
  const each = (name: keyof RunHooks, call: (hook: RunHooks) => void, run: Run): void => {
    for (const hook of hooks) {
      try {
        call(hook)
      } catch (err) {
        console.error(`[orbit] ${name} hook failed for run ${run.id}: ${errorMessage(err)}`)
      }
    }
  }
  return {
    onRunStarted: (run) => each('onRunStarted', (h) => h.onRunStarted?.(run), run),
    onTurnEnded: (run, uptoSeq) => each('onTurnEnded', (h) => h.onTurnEnded?.(run, uptoSeq), run),
    onTurnCompleted: (run, uptoSeq) => each('onTurnCompleted', (h) => h.onTurnCompleted?.(run, uptoSeq), run),
    onCardMoved: (run) => each('onCardMoved', (h) => h.onCardMoved?.(run), run),
  }
}

/** A turn a status move ended, to announce once its writes commit. */
interface TurnEnd {
  runId: string
  uptoSeq: number
  completed: boolean
}

type StatusOptions = Parameters<typeof setRunStatus>[3]

/** How far back a launch checks runs an earlier launch already interrupted. */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000

/** One run's check against its provider record at launch. */
interface RestartCheck {
  outcome: Reconciled
  /** The record as found; an unreadable one (a read that failed or timed out) is not a check and is retried. */
  record: RecoveryRecord
  stored: StoredTurn
}

/** The setting that keeps when Orbit last quit (epoch ms), so the next launch knows its CLIs stopped writing then. */
export const LAST_QUIT_KEY = 'orbit.lastQuitAt'

/** Orbit is quitting: no CLI of its writes a session after now. */
export const markQuit = (db: DatabaseSync, at = Date.now()): void => setSetting(db, LAST_QUIT_KEY, String(at))

/**
 * Owns the provider adapters, persists their events, and broadcasts run changes: by the run's goal, or null for a
 * goal-less run (the board's sessions).
 */
export class RunSupervisor {
  /** Runs whose current turn produced a final assistant message. */
  private finalSeen = new Set<string>()
  /** Observed outside runs a continue is taking over right now. */
  private takingOver = new Set<string>()
  /**
   * When Orbit last quit before this launch (epoch ms; 0 when none was recorded). Every CLI of Orbit's ends at a quit,
   * so a session written after it, with no process of this launch holding it, was written by another process.
   */
  private readonly lastQuitAt: number

  constructor(
    private db: DatabaseSync,
    private adapters: Record<Provider, ProviderAdapter>,
    private broadcast: (goalId: string | null) => void,
    private hooks: RunHooks = {},
  ) {
    const quit = Number(getSetting(this.db, LAST_QUIT_KEY))
    this.lastQuitAt = Number.isFinite(quit) && quit > 0 ? quit : 0
    for (const adapter of Object.values(adapters)) {
      adapter.onEvent((runId, e) => this.handle(runId, e))
    }
  }

  /**
   * Run once at launch, before any IPC call is answered. No CLI process outlives Orbit, so each run that was active
   * when Orbit closed (and each run an earlier launch interrupted within RECOVERY_WINDOW_MS, not yet checked) is
   * settled from the provider's own record, read in parallel and read only: a turn that finished while closed is
   * recovered, a send the record cannot confirm is marked delivery uncertain, and anything else is interrupted. Nothing
   * is ever sent to a provider here.
   */
  async reconcileAfterRestart(): Promise<void> {
    const runs = runsToReconcile(this.db, CLOSED_WHILE_ACTIVE, Date.now() - RECOVERY_WINDOW_MS)
    const outcomes = await Promise.all(runs.map((run) => this.reconcileOne(run)))
    const ends = transaction(this.db, () => runs.map((run, i) => this.settleAfterRestart(run, outcomes[i]!)))
    for (const goalId of new Set(runs.map((r) => r.goalId))) this.broadcast(goalId)
    for (const end of ends) this.announce(end)
  }

  /**
   * What became of the run's last turn, per its provider record. A run with no session id has no record. A read
   * that fails or times out is interrupted, and only a definitive read (a record, or definitely none) is a check.
   */
  private async reconcileOne(run: Run): Promise<RestartCheck> {
    let history: ProviderHistory | null = null
    if (run.nativeRef) {
      try {
        history = await readHistoryCapped(this.adapters[run.provider], run.nativeRef)
      } catch (err) {
        console.warn(`[orbit] history read failed for run ${run.id}: ${errorMessage(err)}`)
        return { outcome: { kind: 'interrupted' }, record: 'unreadable', stored: lastUserTurn(this.db, run.id) }
      }
    }
    const stored = lastUserTurn(this.db, run.id)
    return { outcome: reconcileRun(stored, history), record: history ? 'found' : 'missing', stored }
  }

  /** Applies one reconcile outcome; returns the turn to announce (a recovered turn announces as completed). */
  private settleAfterRestart(run: Run, { outcome, record, stored }: RestartCheck): TurnEnd | null {
    // An unreadable record leaves the run unchecked, so the next launch within the window reads it again.
    if (record !== 'unreadable') markRecoveryChecked(this.db, run.id)
    // The log notes a record that is missing or unreadable, once per change; a run with no note had it found.
    if (record !== (lastRecoveryRecord(this.db, run.id) ?? 'found')) appendEvent(this.db, run.id, { type: 'recovery.record', record })
    if (outcome.kind === 'recovered') {
      appendEvent(this.db, run.id, { type: 'message', role: 'assistant', text: outcome.assistantFinal, final: true, recovered: true })
      this.transition(run, 'idle', { error: null, hasOutput: true, allowTerminal: true })
      // The turn those requests belonged to is over, and the CLI that held them is gone: they can never be answered.
      expirePending(this.db, run.id)
      return { runId: run.id, uptoSeq: lastEventSeq(this.db, run.id), completed: true }
    }
    if (outcome.kind === 'delivery_uncertain') {
      // The run's first message is sent again as a fresh start; a later one needs the session holding the turns
      // before it, so with no record it cannot be sent again at all.
      const resend = stored.isFirst ? 'fresh' : record === 'missing' ? 'none' : undefined
      appendEvent(this.db, run.id, { type: 'delivery.uncertain', text: outcome.text, ...(resend ? { resend } : {}) })
    }
    // A run an earlier launch already interrupted keeps its status and error; its turn end was announced then.
    return this.transition(run, 'interrupted', { error: CLOSED_WHILE_ACTIVE })
  }

  /**
   * Orbit's own hold on the run's session. Held while a process of Orbit's has it. Otherwise releasedAt is when Orbit's
   * last process for it ended this launch, else when Orbit last quit (no CLI outlives a quit), else 0 when no quit was
   * recorded (a first launch, or after a crash): then only the run's last event bounds what reads as written elsewhere.
   * An adapter that cannot tell gives UNKNOWN_HOLD (held), so a session it drives never reads as continued elsewhere.
   */
  orbitHold(runId: string): OrbitHold {
    const run = getRun(this.db, runId)
    const hold = run ? this.adapters[run.provider].hold?.(runId) : undefined
    if (!hold) return UNKNOWN_HOLD
    return { held: hold.live, releasedAt: hold.goneAt ?? this.lastQuitAt }
  }

  /** Another process holds the run's session now: Orbit's idle process for it is stopped once its own jobs end. */
  releaseWhenIdle(runId: string): void {
    const run = getRun(this.db, runId)
    if (run) this.adapters[run.provider].releaseWhenIdle?.(runId)
  }

  /**
   * The provider's own record of a session, read only and bounded like a restart check. Sends nothing.
   */
  readHistory(provider: Provider, nativeRef: string): Promise<ProviderHistory | null> {
    return readHistoryCapped(this.adapters[provider], nativeRef)
  }

  /**
   * Starts a run in a goal, or with goalId null a goal-less run (a session from the board's composer): that one has no
   * goal folder to fall back on, so `opts.folder` is required, absolute and existing, checked before anything is
   * written; and it cannot start from a handoff, which reads a goal's record. The message's text is the step's
   * instruction; its images (already saved, acceptMessage) go with the first message. Rejects only before that message
   * is recorded: a start that fails after it is recorded on the run.
   */
  async startRun(goalId: string | null, provider: Provider, message: UserMessage, opts: StartOptions = {}): Promise<Run> {
    const instruction = message.text
    const goal = goalId === null ? null : getGoalMeta(this.db, goalId)
    if (goalId !== null && !goal) throw new Error(`Unknown goal ${goalId}`)
    if (goalId === null) {
      if (!opts.folder) throw new Error('A session needs a folder to work in')
      if (!isAbsolute(opts.folder)) throw new Error(`The folder must be an absolute path: ${opts.folder}`)
      assertFolder(opts.folder)
      if (opts.handoff) throw new Error('A handoff needs a goal')
    }
    if (opts.forkFrom && opts.forkFrom.provider !== provider) throw new Error('A session forks only into its own provider')
    const defaults = DEFAULT_MODEL[provider]
    const model = opts.model ?? defaults.model
    if (opts.fast && !supportsFast(model)) throw new Error(`Fast mode is not available on ${model}`)
    // Everything a handoff can reject is checked before any row is written.
    const handoff = opts.handoff && goalId !== null ? await this.prepareHandoff(goalId, opts.handoff) : null
    const context = handoff ? renderContext(handoff.packet, handoff.removed) : null
    const firstMessage = opts.firstMessage ?? (context ? `${instruction}\n\n${context}` : instruction)
    const run = transaction(this.db, () => {
      const created = createStepAndRun(this.db, {
        goalId,
        instruction,
        untitled: attachmentsTitle(message.images),
        action: opts.action ?? null,
        parentStepId: handoff?.parentStepId ?? opts.parentStepId ?? null,
        ...(opts.runId ? { runId: opts.runId } : {}),
        provider,
        model,
        effort: opts.effort === undefined ? (defaults.effort ?? null) : opts.effort,
        fast: opts.fast === true,
        permissionProfile: opts.permissionProfile ?? 'auto',
        // A provider switch keeps working where the goal last worked.
        folder: opts.folder ?? (goalId === null ? null : latestRunFolder(this.db, goalId)) ?? goal?.homeFolder ?? '',
        parentRef: opts.parentRef ?? null,
      })
      opts.onCreated?.(created)
      if (!handoff) return created
      saveHandoff(this.db, { stepId: created.stepId, fromRunId: handoff.packet.fromRunId, packet: handoff.packet, removed: handoff.removed })
      return getRun(this.db, created.id)!
    })
    // The first user message is what the agent receives: the instruction, plus the packet on a handoff, or the
    // prepared first message, with the message's images.
    appendEvent(this.db, run.id, {
      type: 'message',
      role: 'user',
      text: firstMessage,
      final: true,
      ...withImages(message.images),
      ...(opts.forkFrom ? { forkedFrom: opts.forkFrom.nativeRef } : {}),
      ...(handoff && context ? { handoff: { instruction, context, items: contextItems(handoff.packet, handoff.removed) } } : {}),
    })
    this.broadcast(goalId)
    this.notify('onRunStarted', run)
    let ended: TurnEnd | null = null
    try {
      assertFolder(run.folder)
      // The adapter emits run.started while start() is pending, so native_ref is
      // stored before start resolves; the explicit write below covers adapters that do not.
      const cfg = { ...this.configFor(run), ...(opts.forkFrom ? { forkFrom: opts.forkFrom.nativeRef } : {}) }
      const { nativeRef } = await this.adapters[provider].start(cfg, { text: firstMessage, images: message.images })
      this.syncSpeed(run.id, cfg)
      if (setNativeRef(this.db, run.id, nativeRef)) this.notify('onCardMoved', run)
      const now = this.requireRun(run.id)
      if (now.status === 'starting') this.transition(now, 'running')
    } catch (err) {
      ended = this.fail(this.requireRun(run.id), err)
    }
    this.broadcast(goalId)
    this.announce(ended)
    return getRun(this.db, run.id)!
  }

  /**
   * Sends a message to an existing run, its images already saved (acceptMessage): text and images are recorded on the
   * user message, so Send again after a restart sends the same images. Rejects before the message is recorded, except
   * with WriterHeldError, which comes after it is (the run's log shows it; the caller hands it to the app that holds
   * the session).
   */
  async continueRun(runId: string, message: UserMessage): Promise<void> {
    let run = this.requireRun(runId)
    const takenOver = isObserved(run) ? await this.takeOver(run) : null
    if (takenOver) run = takenOver.run
    const adapter = this.adapters[run.provider]
    // A takeover that fails before the adapter is touched wrote nothing to the session: it goes back to being observed.
    const undoTakeover = () => {
      if (!takenOver) return
      transaction(this.db, () => {
        unmarkDriven(this.db, runId)
        setRunModel(this.db, runId, takenOver.model)
      })
    }
    try {
      this.assertResumable(run)
    } catch (err) {
      undoTakeover()
      this.broadcast(run.goalId)
      throw err
    }
    appendEvent(this.db, runId, { type: 'message', role: 'user', text: message.text, final: true, ...withImages(message.images) })
    // Continuing reopens a failed or interrupted run.
    this.transition(run, 'running', { error: null, allowTerminal: true })
    this.broadcast(run.goalId)
    let touched = false
    try {
      assertFolder(run.folder)
      touched = true
      // A session taken back from another process: a child of Orbit's still holding it never saw what was written
      // there, so it is stopped and the resume reads the session afresh (a takeover waits for its jobs to end).
      if (takenOver && adapter.hold?.(runId).live) await adapter.stop(runId)
      // Always resume first: resume() is idempotent (adapters no-op on a live session), and after a relaunch or a
      // dead child an idle run has no live session in the adapter even though the database says idle.
      if (run.nativeRef) {
        const cfg = { ...this.configFor(run), nativeRef: run.nativeRef }
        await adapter.resume(cfg)
        this.syncSpeed(run.id, cfg)
      }
      await adapter.send(runId, message)
    } catch (err) {
      // Another process holds the session (the Codex app has the thread open), so the resume was refused and nothing
      // reached it: the run goes back to how it was, observed again if it was taken over, and the caller says why.
      if (err instanceof WriterHeldError) {
        undoTakeover()
        setRunStatus(this.db, runId, run.status, { error: run.error, allowTerminal: true })
        this.broadcast(run.goalId)
        throw err
      }
      if (!touched) undoTakeover()
      const ended = this.fail(this.requireRun(runId), err)
      this.broadcast(run.goalId)
      this.announce(ended)
      // Once resume was attempted the session may live on (a Codex thread/resume persists; a timed-out turn may still
      // run): the run stays driven, so the watcher never observes beside it. A Claude child is stopped, best effort,
      // after the failure is recorded so a stop's own events never replace the error. A Codex thread keeps its
      // mapping: a turn that started despite a timed-out turn/start still records its output into this run.
      if (touched && takenOver && run.provider === 'claude') await adapter.stop(runId).catch(() => {})
    }
  }

  /**
   * Makes a filed outside session Orbit's to drive, before the first continue resumes it. The record is read fresh
   * (read only) and applied, and the takeover is refused unless its last turn completed and nothing was written in
   * the last 2 minutes and no background job it started still runs (continueBlock), so Orbit never writes beside the
   * official app or terminal mid-turn. Then the
   * run is marked driven (an 'external.driven' event records the model; the provider's default when the outside
   * model is unknown). One takeover at a time per run: a second concurrent call is refused. Resolves to the run as
   * driven and the model it had before, so a continue that fails before resuming can undo the takeover.
   */
  private async takeOver(run: Run): Promise<{ run: Run; model: string }> {
    if (this.takingOver.has(run.id)) throw new Error('Orbit is already taking this session over')
    this.takingOver.add(run.id)
    try {
      let history: ProviderHistory | null
      try {
        history = await this.readHistory(run.provider, run.nativeRef!)
      } catch (err) {
        throw new Error(`Orbit could not read this session's record: ${errorMessage(err)}`)
      }
      const outcome = transaction(this.db, () => {
        applyRecord(this.db, run.id, history)
        const fresh = this.requireRun(run.id)
        const block = continueBlock(fresh, Date.now())
        if (block) return { block, model: fresh.model }
        const defaultModel = fresh.model === UNKNOWN_MODEL
        const model = defaultModel ? DEFAULT_MODEL[fresh.provider].model : fresh.model
        if (!markDriven(this.db, fresh.id, Date.now())) throw new Error('Orbit is already taking this session over')
        if (defaultModel) setRunModel(this.db, fresh.id, model)
        appendEvent(this.db, fresh.id, { type: 'external.driven', model, defaultModel })
        return { block: null, model: fresh.model }
      })
      this.broadcast(run.goalId)
      if (outcome.block) throw new Error(outcome.block.message)
      return { run: this.requireRun(run.id), model: outcome.model }
    } finally {
      this.takingOver.delete(run.id)
    }
  }

  /**
   * Chad's choice on the run's open uncertain delivery: 'resend' sends its message again once, whole as stored (text,
   * images and handoff), resuming the session, or starting the run fresh when no session holds it; 'dismiss' only
   * records the choice. The resolution is stored before anything is sent, so a repeat or concurrent call finds
   * nothing open and is a no-op ({ ok: false }).
   */
  async resolveDelivery(runId: string, action: 'resend' | 'dismiss'): Promise<{ ok: boolean }> {
    const run = this.requireRun(runId)
    // Claim synchronously: the read, the checks and the append share one transaction and no await sits between them.
    // A send that cannot start throws before the append, leaving the delivery open so it can still be dismissed.
    const open = transaction(this.db, () => {
      const delivery = openDelivery(this.db, runId)
      if (delivery === null) return null
      if (action === 'resend' && delivery.resend === 'none') throw new Error(START_NEW_RUN)
      if (action === 'resend' && delivery.resend !== 'fresh') this.assertResumable(run)
      // An open delivery is the run's last user message (one after it would have closed it): that message goes again.
      const sent = lastUserEvent(this.db, runId)!
      appendEvent(this.db, runId, { type: 'delivery.resolved' })
      return { resend: delivery.resend, sent }
    })
    if (open === null) return { ok: false }
    const message = { text: open.sent.text, images: open.sent.images ?? [] }
    if (action === 'dismiss') this.broadcast(run.goalId)
    else if (open.resend === 'fresh') await this.startFresh(run, message, open.sent.handoff)
    else await this.continueRun(runId, message)
    return { ok: true }
  }

  /**
   * Starts an existing run anew with `message` as its first message: a new provider session (a new Claude session id,
   * a new Codex thread) whose id replaces the run's. For a send no provider session ever received. A handoff's first
   * message keeps its `handoff`, so the log still shows the instruction with the context collapsed.
   */
  private async startFresh(run: Run, message: UserMessage, handoff: Extract<NormalizedEvent, { type: 'message' }>['handoff']): Promise<void> {
    appendEvent(this.db, run.id, {
      type: 'message',
      role: 'user',
      text: message.text,
      final: true,
      ...withImages(message.images),
      ...(handoff ? { handoff } : {}),
    })
    this.transition(run, 'starting', { error: null, allowTerminal: true })
    this.broadcast(run.goalId)
    let ended: TurnEnd | null = null
    try {
      assertFolder(run.folder)
      const { nativeRef: _old, ...cfg } = this.configFor(run)
      const { nativeRef } = await this.adapters[run.provider].start(cfg, message)
      this.syncSpeed(run.id, cfg)
      if (setNativeRef(this.db, run.id, nativeRef)) this.notify('onCardMoved', run)
      const now = this.requireRun(run.id)
      if (now.status === 'starting') this.transition(now, 'running')
    } catch (err) {
      ended = this.fail(this.requireRun(run.id), err)
    }
    this.broadcast(run.goalId)
    this.announce(ended)
  }

  /**
   * Holds a run's session in Orbit's own provider process for live voice, sending nothing: resumes it (a no-op when it
   * is live there already). Rejects with WriterHeldError when another app holds it.
   */
  async holdForVoice(runId: string, nativeRef: string): Promise<void> {
    const run = this.requireRun(runId)
    const cfg = { ...this.configFor(run), nativeRef }
    await this.adapters[run.provider].resume(cfg)
    this.syncSpeed(run.id, cfg)
  }

  private assertResumable(run: Run): void {
    if (isTerminal(run.status) && !run.nativeRef) throw new Error(`Run ${run.id} has no native session to resume`)
  }

  /** Delivers an answer to the CLI exactly once. A repeat, or a request that can no longer be answered, is a no-op. */
  async answer(pendingId: string, answer: RequestAnswer): Promise<AnswerResult> {
    const pending = getPending(this.db, pendingId)
    if (!pending) return { ok: false, reason: 'not_found' }
    if (pending.state === 'expired') return { ok: false, reason: 'expired' }
    // Claim first: a second or concurrent call sees a non-open row and is a no-op.
    if (!answerPending(this.db, pendingId)) return { ok: false, reason: 'already_answered' }
    const run = this.requireRun(pending.runId)
    // An outside session's requests are answered in the app that holds them, never by Orbit.
    if (isObserved(run)) {
      expirePendingById(this.db, pendingId)
      this.broadcast(run.goalId)
      return { ok: false, reason: 'expired' }
    }
    try {
      await this.adapters[run.provider].answer(run.id, pending.providerRequestId, answer)
    } catch (err) {
      // The provider closed the request itself: it can never be answered, so offering it again would only fail.
      if (err instanceof RequestGoneError) {
        expirePendingById(this.db, pendingId)
        this.broadcast(run.goalId)
        return { ok: false, reason: 'expired' }
      }
      reopenPending(this.db, pendingId)
      this.broadcast(run.goalId)
      throw err
    }
    this.broadcast(run.goalId)
    return { ok: true }
  }

  async interrupt(runId: string): Promise<void> {
    const run = this.requireRun(runId)
    // Nothing to interrupt on a run that already ended; never overwrite failed or completed.
    if (run.status === 'failed' || run.status === 'completed') return
    // Orbit holds no process for an outside session; only the app or terminal running it can stop it.
    if (isObserved(run)) throw new Error(`This session runs outside Orbit. Stop it in ${OUTSIDE_PLACE[run.outside.startedIn]}`)
    await this.adapters[run.provider].interrupt(runId)
    // A run that failed or finished while the adapter call was pending keeps that outcome (setRunStatus refuses).
    // Interrupting an idle run ends no turn: its last turn already ended.
    const ended = this.transition(this.requireRun(runId), 'interrupted')
    this.broadcast(run.goalId)
    this.announce(ended)
  }

  /** The previewed packet for a handoff from a run of this goal, or a clear error. */
  private async prepareHandoff(goalId: string, req: HandoffRequest) {
    const source = sourceRun(this.db, goalId, req.fromRunId)
    const packet = await packetForSend(this.db, goalId, req)
    return { packet, removed: req.removed, parentStepId: source.stepId }
  }

  /**
   * Turns fast mode on or off for a run mid-session: stored, and its next message runs at it (the adapter relaunches a
   * Claude process or sets the next Codex turn's tier). Refused on a model without fast mode, or an outside session's
   * run, whose speed is its own app's.
   */
  setFast(runId: string, fast: boolean): void {
    const run = this.requireRun(runId)
    if (!speedChangeable(run)) throw new Error(`Fast mode is not available on ${run.model}`)
    if (run.fast === fast) return
    setRunFast(this.db, runId, fast)
    this.adapters[run.provider].setFast?.(runId, fast)
    this.broadcast(run.goalId)
  }

  /**
   * A speed Chad changed while the run's session was being started or resumed (setFast found no session to tell)
   * reaches it now: the session was made from the config read before.
   */
  private syncSpeed(runId: string, cfg: RunConfig): void {
    const run = getRun(this.db, runId)
    if (run && run.origin === 'orbit' && run.fast !== cfg.fast) this.adapters[run.provider].setFast?.(runId, run.fast)
  }

  /** The installed CLI's version for the provider; null when its adapter does not track one or it does not read. */
  cliVersion(provider: Provider): Promise<string | null> {
    return this.adapters[provider].cliVersion?.() ?? Promise.resolve(null)
  }

  private configFor(run: Run): RunConfig {
    return {
      runId: run.id,
      folder: run.folder,
      model: run.model,
      ...(run.effort ? { effort: run.effort } : {}),
      // Orbit's own runs name their speed both ways, so a speed turned off sticks across a resume.
      ...(run.origin === 'orbit' ? { fast: run.fast } : {}),
      permissionProfile: run.permissionProfile,
      ...(run.nativeRef ? { nativeRef: run.nativeRef } : {}),
    }
  }

  private requireRun(runId: string): Run {
    const run = getRun(this.db, runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    return run
  }

  /** Fails the run unless it already ended (it then keeps its outcome). Returns the turn this ended, if any. */
  private fail(run: Run, err: unknown): TurnEnd | null {
    return this.transition(run, 'failed', { error: errorMessage(err) })
  }

  /**
   * Every status move goes through here. `run` is the run as it was before the move. Returns the turn the move
   * ended (the run was active and no longer is; completed when it went idle), with the run's last event sequence,
   * for `announce` once the writes commit; null when the status did not move or no turn ended.
   */
  private transition(run: Run, status: RunStatus, opts: StatusOptions = {}): TurnEnd | null {
    const moved = setRunStatus(this.db, run.id, status, opts)
    if (!isActive(status)) this.finalSeen.delete(run.id)
    // A turn starting in Orbit: the jobs its record showed between turns are read again once it ends, never shown stale.
    else if (moved && !isActive(run.status)) clearDrivenJobs(this.db, run.id)
    if (!moved || !isActive(run.status) || isActive(status)) return null
    return { runId: run.id, uptoSeq: lastEventSeq(this.db, run.id), completed: status === 'idle' }
  }

  /** After the writes committed: tells the hooks the turn ended, and when it completed, the completion too. */
  private announce(end: TurnEnd | null): void {
    const run = end && getRun(this.db, end.runId)
    if (!end || !run) return
    this.notify('onTurnEnded', run, end.uptoSeq)
    if (end.completed) this.notify('onTurnCompleted', run, end.uptoSeq)
  }

  private handle(runId: string, e: NormalizedEvent): void {
    // The hottest event: a touch needs only the id (an unknown or observed run updates no row), so it skips the run read.
    if (e.type === 'heartbeat') {
      touch(this.db, runId)
      return
    }
    const run = getRun(this.db, runId)
    if (!run) return
    // A session continued elsewhere is observed from its record: a child of Orbit's still holding it (released once its
    // own jobs end) writes nothing to the run, so its turns are not recorded twice nor its status moved beside the
    // record (touch skips it too).
    if (isObserved(run)) return
    // One event's writes (event row, last_event_at, status, requests) land together in one commit.
    // record() runs inside the transaction (run.failed fails the run there), so hooks fire only after the commit.
    // A run.started's ref is stored whatever the run's status.
    let cardMoved = false
    const ended = transaction(this.db, () => {
      if (e.type === 'run.started') cardMoved = setNativeRef(this.db, runId, e.nativeRef)
      return this.record(run, e)
    })
    this.broadcast(run.goalId)
    if (cardMoved) this.notify('onCardMoved', run)
    this.announce(ended)
  }

  /** Tells a hook, after the writes committed; a hook that throws is logged and never reaches the run. */
  private notify(hook: keyof RunHooks, run: Run, uptoSeq = 0): void {
    try {
      this.hooks[hook]?.(run, uptoSeq)
    } catch (err) {
      console.error(`[orbit] ${hook} hook failed for run ${run.id}: ${errorMessage(err)}`)
    }
  }

  /** Stores one event and applies it to the run. Returns the turn it ended, if it did. */
  private record(run: Run, e: NormalizedEvent): TurnEnd | null {
    const runId = run.id
    appendEvent(this.db, runId, e)
    // Whatever the status: the run is recorded at the speed it really has, so a resume stops asking for fast mode.
    if (e.type === 'speed.standard' && !e.temporary) setRunFast(this.db, runId, false)
    // A user message the agent reports (a request live voice handed to Codex; Orbit stores the ones it sends itself)
    // reopens an ended run, as continueRun does. The turn.started before it on the ended run was only recorded.
    if (e.type === 'message' && e.role === 'user' && isTerminal(run.status)) {
      this.transition(run, 'running', { error: null, allowTerminal: true })
      return null
    }
    // Late events never override failed, completed or interrupted; they are only recorded.
    if (!isTerminal(run.status)) {
      switch (e.type) {
        case 'run.failed':
          return this.fail(run, new Error(e.message))
        case 'run.started':
          this.transition(run, 'running')
          break
        case 'turn.started':
          this.transition(run, 'running')
          break
        case 'message':
          if (e.role === 'assistant') {
            if (e.final) this.finalSeen.add(runId)
            if (run.status !== 'running') this.transition(run, 'running')
          }
          break
        case 'tool.started':
          if (run.status !== 'running') this.transition(run, 'running')
          break
        case 'request.opened':
          openPending(this.db, runId, e)
          break
        case 'request.closed':
          closePendingByProviderId(this.db, runId, e.providerRequestId)
          break
        case 'turn.completed':
          // Only a live turn completes: a repeated turn.completed on an idle run spends no second model call.
          return this.transition(run, 'idle', { hasOutput: this.finalSeen.has(runId) })
      }
    }
    return null
  }
}
