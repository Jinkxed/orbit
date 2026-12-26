import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord } from '../../shared/guards'
import { isObserved, markHolds } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import { isCliProvider, type AgentChoice, type Run } from '../../shared/types'
import { discardAttachments, isRecorded, saveAttachments, sendOrDiscard } from '../attachments'
import type { BoardProjection } from '../boardProjection'
import type { ClaudeAdapter } from '../providers/claude/adapter'
import type { ManagedRuns } from '../managedRuns'
import { userInput } from '../providers/codex/adapter'
import type { TurnSteerParams } from '../providers/codex/protocol/v2/TurnSteerParams'
import type { TurnSteerResponse } from '../providers/codex/protocol/v2/TurnSteerResponse'
import { DeliveryCancelledError, type DeliveryGuard } from '../providers/types'
import { heldElsewhere, sendInOrbit, type SessionsDeps } from '../sessions'
import { oneDiscoveryPerAction } from '../skills/discover'
import { runActivity } from '../outside/file'
import { waitAtMost } from '../timeout'
import { stmt, transaction } from '../store/db'
import { appendEvent, getRun, hasUncertainDelivery, listOpenPendingForRun, runDoneMark } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { controlActions, dropQueuedFollowUp, mobileAnswer, mobilePrompt, mobileTurn, queuedFor, queueFollowUp, sessionSettings, type MobilePrompt } from './controls'
import { attachmentHashInput, mobileAttachmentSupport, mobileMessage } from './message'
import { deliveryPending, deliveryRoom, retireInactiveDeliveries, withDeliveryReceipt } from './receipts'
import { transcriptWindow } from './transcript'
import { mobileTheme } from './theme'

export interface Target {
  id: string
  nativeRef: string
  folder: string
}

interface MobileRequestSource {
  currentRequest(runId: string, providerRequestId: string): { request: unknown; generation: string } | undefined
}

export interface MobileDeps extends SessionsDeps {
  displayBoard?: BoardProjection
  supervisor: SessionsDeps['supervisor'] & Pick<RunSupervisor, 'continueRun' | 'answer' | 'terminalHolds' | 'folderChangeBusy'> &
    Partial<Pick<RunSupervisor, 'currentStopTurn' | 'interruptCurrentTurn' | 'heldFor' | 'setModel' | 'setEffort'>>
  startingChoice?: () => AgentChoice
  claude: Pick<ClaudeAdapter, 'currentRequest'>
  codex?: MobileRequestSource
  gemini?: MobileRequestSource
  interactive?: () => boolean
  controlRevision?: () => number
  saveSessionDone?: (refs: SessionRef[], done: boolean) => void
  work?: {
    managed: Pick<ManagedRuns, 'mobileList' | 'mobileDraft' | 'state' | 'runNow'>
    todosChanged(): void
  }
  /** Codex's strict steer, on Orbit's owning connection. Recheck current immediately before the native RPC write. */
  steer?: {
    current(runId: string, nativeRef: string, turnId: string): boolean
    send(runId: string, params: TurnSteerParams, current: () => boolean): Promise<TurnSteerResponse | undefined>
  }
}

export function targetOf(run: Run, home = false): Target | undefined {
  if (run.provider === 'copilot' || (!home && run.provider !== 'claude') || !isCliProvider(run.provider) || run.origin !== 'orbit' || isObserved(run) || !run.nativeRef ||
      run.permissionProfile !== 'auto' || run.extraFolders.length || run.extraFoldersError ||
      run.stopping || run.stopUnfinished || !run.folder) return
  return { id: run.id, nativeRef: run.nativeRef, folder: run.folder }
}

export function selected(deps: MobileDeps, target: Target, run = getRun(deps.db, target.id), home = false, allowDone = false) {
  const { db } = deps
  if (!run || targetOf(run, home)?.nativeRef !== target.nativeRef || run.folder !== target.folder ||
      heldElsewhere(deps, run) || deps.providerShown?.(run.provider) === false) return
  if (!allowDone) {
    const mark = runDoneMark(db, run.id)
    if (!mark || (home ? markHolds(mark.doneAt, runActivity(run)) : mark.doneAt !== null)) return
  }
  return run
}

export const mobileTitle = (run: Run) => (run.sessionTitle || run.generatedTitle || run.title || 'Claude session').slice(0, 160)

// Fetch the exact input from the current Claude process. An id in the database
// alone cannot distinguish a cancelled approval from its replacement.
function approval({ db, claude }: MobileDeps, run: Run) {
  const open = listOpenPendingForRun(db, run.id)
  if (!open.length) return null
  const pending = open[0]
  if (open.length !== 1 || pending.kind !== 'approval') return
  if (run.provider !== 'claude') return
  const live = claude.currentRequest(run.id, pending.providerRequestId)
  const req = live?.request
  if (!live || req?.tool_name !== 'Bash' || !isRecord(req.input)) return
  const { command } = req.input
  if (typeof command !== 'string' || !command.trim() || command.length > 4096 ||
      /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(command) ||
      Object.keys(req.input).some(k => !['command', 'description', 'timeout'].includes(k))) return
  if (req.cwd && req.cwd !== run.folder) return
  const path = req.blocked_path
  if (path !== undefined && (typeof path !== 'string' || path.length > 2048)) return
  return { id: pending.id, generation: live.generation, command, path }
}

export interface SessionCompletion {
  generation: string
  done: boolean
  family?: { generation: string; sideCount: number }
}

function snapshot(read: ReturnType<typeof transcriptWindow>, raw: Record<string, unknown>, deps: MobileDeps,
  run: Run, session: string, ask: ReturnType<typeof approval>, busy: boolean,
  controls?: NonNullable<ReturnType<typeof mobileTurn>>['wire'], prompt?: MobilePrompt, completion?: SessionCompletion,
  settings?: ReturnType<typeof sessionSettings>, fastQueue = false) {
  const { db } = deps
  const receiptID = fastQueue && raw.session === session && typeof raw.receiptID === 'string' &&
    raw.receiptID.length === 36 && operationUUID.test(raw.receiptID)
    ? raw.receiptID : undefined
  const page = {
    status: 'ok' as const, session, title: mobileTitle(run), ...mobileAttachmentSupport, theme: mobileTheme(db),
    folder: ask?.path ? run.folder + '\nRequested path: ' + ask.path : run.folder,
    ...(settings ? { settings } : {}),
    ...(controls ? { controls, queueAttachments: true as const } : {}),
    ...(fastQueue ? { fastQueue: true as const } : {}),
    ...(receiptID ? { receiptID, receiptStatus: operationStatus(db, run.id, session + ':' + receiptID) } : {}),
    ...(completion ? { completion } : {}),
    ...(prompt ? { prompt } : {}),
    ...(completion?.done ? { blocked: 'Reopen this session to send a message.' }
      : ask ? { command: ask.command, generation: ask.generation }
      : ask === undefined ? { blocked: 'Review this request on your Mac.' }
      : busy ? { blocked: 'Waiting for the Mac to finish.' } : {}),
  }
  return read(db, run, deps.controlRevision?.(), page, raw)
}

// Persist 'unknown' until the provider confirms. Only a live operation can still be updating.
const changing = new WeakMap<DatabaseSync, Set<string>>()
const operationUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const replyKey = (id: string) => 'reply:' + id

function receiptStatus(db: DatabaseSync, runId: string, id: string, status: unknown) {
  if (status === 'unknown' && changing.get(db)?.has(id)) return 'updating'
  if (status === 'unknown' && deliveryPending(db, replyKey(id))) return 'sending'
  const queued = queuedFor(db, runId) === id
  return status === 'queued' && !queued ? 'dropped' : status === 'unknown' && queued ? 'sending' : status
}

function operationStatus(db: DatabaseSync, runId: string, id: string) {
  const prior = stmt(db, 'SELECT status FROM mobile_receipts WHERE id = ?').get(id)
  return String(receiptStatus(db, runId, id, prior?.status) ?? 'missing')
}

/** Home receipts disclose only an operation status. The caller has already authenticated the current Home grant. */
export function mobileHomeReceipt(db: DatabaseSync, card: string, operation: unknown) {
  const match = /^([^:\s]{1,80}):[A-Za-z0-9_-]{43}$/.exec(card)
  if (!match || typeof operation !== 'string' || !operation || operation.length > 80) return { status: 'denied' }
  return { status: operationStatus(db, match[1]!, card + ':' + operation) }
}

async function deliverMobileMessage(deps: MobileDeps, run: Run, message: NonNullable<ReturnType<typeof mobileMessage>>,
  guard: DeliveryGuard, restoreCancelled = false, resumeSignal?: AbortSignal) {
  const images = await saveAttachments(message.images).catch(() => undefined)
  if (!images) return false // No send was attempted. A queued draft can safely be restored.
  try {
    guard()
  } catch {
    await discardAttachments(images)
    return false
  }
  const stored = { text: message.text, images }
  let dispatched = false
  const check: DeliveryGuard = dispatch => {
    if (dispatch && dispatched) throw new DeliveryCancelledError('Mobile delivery was already attempted')
    guard(dispatch)
    if (dispatch) dispatched = true
  }
  check.existingSessionOnly = true
  check.beforeResume = () => guard()
  check.resumeSignal = resumeSignal
  try {
    await sendOrDiscard(stored, () => oneDiscoveryPerAction(() => sendInOrbit(deps, run, stored, check)), isRecorded)
  } catch (err) {
    if (restoreCancelled && !dispatched && err instanceof DeliveryCancelledError) return false
    throw err
  }
  return dispatched
}

// Reserve the id before dispatch. If Orbit quits or loses a receipt in the
// middle of a write, the phone can look it up but never dispatch it again.
export function mobileRun(deps: MobileDeps, target: Target, peer: string, active: () => boolean, card?: string, completion?: SessionCompletion,
  read = transcriptWindow()) {
  const { db, supervisor } = deps
  if (!card) retireInactiveDeliveries(db) // Home retires these when its connection opens.
  const current = () => active() ? selected(deps, target, undefined, !!card) : undefined
  const interactive = () => !!card && deps.interactive?.() === true
  const denied = { status: 'denied' }
  return async (sender: string, raw: unknown): Promise<ReturnType<typeof snapshot> | { status: string }> => {
    if (sender !== peer || !isRecord(raw)) return denied
    const { action, id: operation, text, generation } = raw
    const completedRead = action === 'read' && completion?.done && interactive()
    const run = completedRead && active() ? selected(deps, target, undefined, true, true) : current()
    if (!run) return denied
    const session = card ?? run.id
    const busy = () => run.status !== 'idle' || !!supervisor.folderChangeBusy(run.id) || hasUncertainDelivery(db, run.id)
    if (action === 'read') {
      const ask = completedRead ? null : approval(deps, run)
      const controls = interactive() && !completedRead
      return snapshot(read, raw, deps, run, session, ask, busy(), controls ? mobileTurn(deps, run)?.wire : undefined,
        controls && ask === undefined ? mobilePrompt(deps, run)?.wire : undefined,
        completion, controls ? sessionSettings(deps, run) : undefined, interactive() && !!supervisor.heldFor)
    }
    if (raw.session !== session || typeof operation !== 'string' || !operation || operation.length > 80) return denied
    const id = card ? card + ':' + operation : operation
    const prior = stmt(db, 'SELECT hash, status FROM mobile_receipts WHERE id = ?').get(id)
    const priorStatus = receiptStatus(db, run.id, id, prior?.status)
    if (action === 'receipt') return { status: priorStatus ? String(priorStatus) : 'missing' }
    if (controlActions.has(action)) {
      if (!interactive()) return denied
      // A later opt-in must never authorize an earlier pending write.
      const revision = deps.controlRevision?.()
      const interactiveRun = () => interactive() && deps.controlRevision?.() === revision ? current() : undefined
      const fields = action === 'sessionSetting' ? ['model', 'effort'] : action === 'queue' ? ['text', 'images'] : action === 'steer' ? ['text']
        : action === 'stop' ? ['confirmed'] : action === 'answer' ? ['answers'] : []
      if (Object.keys(raw).some(key => !['action', 'id', 'session', 'generation'].includes(key) && !fields.includes(key))) return { status: 'invalid' }
      // The control envelope keeps its limit. mobileMessage applies the attachment budget separately.
      const { images, ...envelope } = raw
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 8192) return { status: 'invalid' }
      const queuedMessage = action === 'queue' ? mobileMessage(text, images) : undefined
      if (action === 'queue' && (!queuedMessage || (images !== undefined && !queuedMessage.images.length))) return { status: 'invalid' }
      const hash = createHash('sha256').update(JSON.stringify([session, action, generation, text, raw.answers, raw.confirmed,
        ...(action === 'sessionSetting' ? [raw.model, raw.effort] : []),
        ...(queuedMessage ? attachmentHashInput(queuedMessage.images) : [])])).digest('hex')
      if (prior) return { status: prior.hash === hash ? String(priorStatus) : 'conflict' }
      if (action === 'sessionSetting') {
        const settings = sessionSettings(deps, run)
        if (!settings || settings.generation !== generation) return { status: 'stale' }
        const { model, effort } = raw
        const change = typeof model === 'string' && effort === undefined && settings.models.some(m => m.id === model)
          ? (check: () => () => void) => supervisor.setModel!(run.id, model, check)
          : typeof effort === 'string' && model === undefined && settings.efforts.includes(effort)
            ? (check: () => () => void) => supervisor.setEffort!(run.id, effort, check) : undefined
        if (!change) return { status: 'invalid' }
        stmt(db, "INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,'unknown')").run(id, hash)
        const pending = changing.get(db) ?? new Set<string>()
        changing.set(db, pending)
        pending.add(id)
        let status = 'stale'
        const apply = async () => {
          try {
            // Wait behind earlier desktop picks before validating. A provider can also wait behind a send.
            await change(() => {
              const latest = interactiveRun()
              if (!latest || sessionSettings(deps, latest)?.generation !== generation) throw new Error('Settings changed')
              status = 'refused'
              return () => {
                if (!interactiveRun()) throw new Error('Mobile access changed')
              }
            })
            status = 'updated'
          } catch { /* A provider refusal rolls the change back in the supervisor. */ }
          pending.delete(id)
          if (active()) stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
        }
        // The gateway handles one request at a time. Leave it free for Stop during a slow provider update.
        const settled = await waitAtMost(apply(), 250)
        return active() ? { status: settled ? status : 'updating' } : denied
      }
      const turnAction = action === 'queue' || action === 'steer' || action === 'stop' ? action : undefined
      const turn = turnAction ? mobileTurn(deps, run, turnAction) : undefined
      const prompt = !turnAction && approval(deps, run) === undefined ? mobilePrompt(deps, run) : undefined
      if (typeof generation !== 'string' || generation !== (turnAction ? turn?.wire.generation : prompt?.wire.generation)) {
        return { status: 'stale' }
      }
      const message = action === 'steer' ? mobileMessage(text, undefined) : undefined
      const answer = prompt && mobileAnswer(prompt, action, raw.answers)
      if ((action === 'stop' && raw.confirmed !== true) || (action === 'steer' && !message) ||
          (!turnAction && !answer)) return { status: 'invalid' }
      if (action === 'queue' && (!turn?.wire.queue || supervisor.heldFor?.(run.id).length)) return { status: 'busy' }
      if (action === 'steer' && !turn?.wire.steer) return { status: 'stale' }
      stmt(db, 'INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,?)').run(id, hash, action === 'queue' ? 'queued' : 'unknown')
      if (queuedMessage && turn) {
        queueFollowUp(deps, run.id, id, turn.start, active, interactiveRun, (next, guard) =>
          deliverMobileMessage(deps, next, queuedMessage, guard))
        return { status: 'queued' }
      }
      const sameTurn = () => {
        const next = interactiveRun()
        const fresh = next && mobileTurn(deps, next, turnAction)
        return fresh?.wire.generation === generation ? fresh : undefined
      }
      let status = 'unknown'
      try {
        if (action === 'stop') {
          const stopped = turn?.stopTurn && await supervisor.interruptCurrentTurn?.(run.id, turn.stopTurn, () => !!sameTurn())
          if (stopped && turn && active()) dropQueuedFollowUp(db, run.id, turn.start)
          status = stopped ? 'stopRequested' : 'stale'
        } else if (action === 'steer' && turn?.codexTurn && message && deps.steer) {
          const stillSteerable = () => sameTurn()?.wire.steer === true
          const result = await oneDiscoveryPerAction(() => deps.steer!.send(run.id, {
            threadId: target.nativeRef, expectedTurnId: turn.codexTurn!, input: userInput({ text: message.text, images: [] }),
          }, stillSteerable))
          status = !result ? 'stale' : result.turnId === turn.codexTurn ? 'accepted' : 'unknown'
        } else if (prompt && answer) {
          const result = await supervisor.answer(prompt.id, answer, {
            generation: prompt.nativeGeneration,
            current: () => {
              const next = interactiveRun()
              return !!next && mobilePrompt(deps, next)?.wire.generation === generation
            },
          })
          status = result.ok ? 'answered' : 'stale'
        }
      } catch { /* A provider may have received the write. Keep the receipt reserved. */ }
      transaction(db, () => {
        if (action === 'steer' && status === 'accepted' && message && getRun(db, run.id)?.nativeRef === target.nativeRef) {
          appendEvent(db, run.id, { type: 'message', role: 'user', text: message.text, final: true, steer: true })
        }
        if (active()) stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
      })
      return active() ? { status } : denied
    }
    const message = action === 'reply' ? mobileMessage(text, raw.images) : undefined
    if (action === 'reply' && !message) return { status: 'invalid' }
    const hash = createHash('sha256').update(JSON.stringify([session, action, text, generation,
      ...(message ? attachmentHashInput(message.images) : [])])).digest('hex')
    if (prior) return { status: prior.hash === hash ? String(raw.pendingReceipt === true ? priorStatus : prior.status) : 'conflict' }
    const ask = approval(deps, run)
    const revision = deps.controlRevision?.()
    const key = replyKey(id)
    if (message) {
      if (!deliveryRoom(db, key, run.id) || ask !== null || busy()) return { status: 'busy' }
    } else if (action === 'allow' || action === 'deny') {
      if (!ask || ask.generation !== generation) return { status: 'stale' }
    } else return { status: 'invalid' }
    stmt(db, "INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,'unknown')").run(id, hash)
    if (message) return withDeliveryReceipt(db, key, run.id, raw.pendingReceipt, active, async lease => {
      let status = 'unknown'
      try {
        const sent = await deliverMobileMessage(deps, run, message, dispatch => {
          lease.signal.throwIfAborted()
          if (!current() || deps.controlRevision?.() !== revision || listOpenPendingForRun(db, run.id).length) {
            throw new DeliveryCancelledError('Mobile session unavailable')
          }
          if (dispatch) lease.dispatched()
        }, raw.pendingReceipt === true, lease.signal)
        status = sent ? 'accepted' : 'invalid'
      } catch { /* An attempted write may have reached the provider. */ }
      if (!active() || lease.signal.aborted) return denied
      stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
      return { status }
    })
    let status = 'unknown'
    try {
      if (ask) {
        const result = await supervisor.answer(ask.id, { kind: 'approval', decision: action === 'allow' ? 'accept' : 'decline' }, {
          generation: ask.generation,
          current: () => !!current() && approval(deps, run)?.generation === ask.generation,
        })
        status = result.ok ? 'answered' : 'stale'
      }
    } catch { /* Unknown delivery stays reserved. Never expose a provider error to the phone. */ }
    if (!active()) return denied
    stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
    return { status }
  }
}
