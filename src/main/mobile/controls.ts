import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { toUSVString } from 'node:util'
import { isRecord } from '../../shared/guards'
import { codexCommandDecision, describePending, GEMINI_PERMISSION_METHOD } from '../../shared/pendingPrompt'
import { effectiveModelVisibility, effortsFor, findModel, geminiEffort, listedRunModels, MODELS_SHOWN_KEY, parseShown } from '../../shared/models'
import { type AgentChoice, type Run, type RequestAnswer } from '../../shared/types'
import { QUESTION_METHOD, requestKey } from '../providers/codex/requests'
import { DeliveryCancelledError, type DeliveryGuard } from '../providers/types'
import { getSetting } from '../store/settings'
import { stmt } from '../store/db'
import { hasUncertainDelivery, listOpenPendingForRun, USER_EVENTS, USER_MESSAGE } from '../store/runs'
import type { MobileDeps } from './run'

export const controlActions: ReadonlySet<unknown> = new Set(['sessionSetting', 'queue', 'steer', 'stop', 'allowOnce', 'denyRequest', 'answer'])
const questionKey = (key: string) => !['__proto__', 'constructor', 'prototype'].includes(key)
const displayText = (value: string) => toUSVString(value) === value && !/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function mobileModelVisibility(deps: MobileDeps, saved: AgentChoice | undefined) {
  return effectiveModelVisibility(parseShown(getSetting(deps.db, MODELS_SHOWN_KEY)),
    deps.providerShown?.('claude') === false, deps.providerShown?.('gemini') === false,
    saved?.provider === 'gemini' ? saved.model : undefined)
}

// A session keeps its provider and route. Always include its current model, even when hidden on Home.
export function sessionSettings(deps: MobileDeps, run: Run) {
  const { supervisor } = deps
  if (!supervisor.setModel || !supervisor.setEffort) return
  const current = findModel(run.model, run.provider)
  if (!current) return
  // Only the Claude and Gemini catalogs share models. Codex polls need no Home defaults.
  const shown = run.provider === 'codex' ? parseShown(getSetting(deps.db, MODELS_SHOWN_KEY))
    : mobileModelVisibility(deps, deps.startingChoice?.())
  const models = listedRunModels(run, shown)
    .sort((a, b) => Number(b === current) - Number(a === current)).slice(0, 16)
    .map(({ id, label }) => ({ id, label }))
  if (!models.length) return
  const effort = run.provider === 'gemini' ? geminiEffort(run.model, run.effort) : run.effort
  const options = { models, model: current.id, efforts: effortsFor(current.id, run.provider), effort, fast: run.fast }
  if (Buffer.byteLength(JSON.stringify(options)) > 8192) return
  return { ...options, generation: digest([run.id, run.nativeRef, run.folder, run.provider, deps.controlRevision?.(), options]) }
}

type Question = { text: string; header: string; options: { label: string; description: string }[]; freeText: boolean; multiSelect: boolean }
type PromptBody =
  | { kind: 'approval'; title: string; details: string; allow: boolean; deny: boolean }
  | { kind: 'question'; questions: Question[] }
export type MobilePrompt = PromptBody & { generation: string }

const currentEvent = "json_extract(payload, '$.historical') IS NULL"
const latestTurnEvent = (type: string, columns = 'seq') => `SELECT ${columns} FROM events WHERE run_id = ?1 AND type = '${type}'
  AND ${currentEvent} ORDER BY seq DESC LIMIT 1`
const laterFailure = `EXISTS (SELECT 1 FROM events WHERE run_id = ?1 AND type = 'run.failed' AND seq > turn.start AND ${currentEvent})`
const laterSend = `EXISTS (SELECT 1 FROM ${USER_EVENTS} WHERE run_id = ?1 AND ${USER_MESSAGE} AND seq > turn.start AND ${currentEvent}
  AND json_extract(payload, '$.steer') IS NULL)`

function turnEvents(db: DatabaseSync, id: string) {
  const row = stmt(db, `SELECT turn.start, (${latestTurnEvent('turn.completed')}) AS end,
    ${laterFailure} AS failed, ${laterSend} AS sent, turn.turn_id
    FROM (${latestTurnEvent('turn.started', "seq AS start, json_extract(payload, '$.turnId') AS turn_id")}) turn`).get(id)
  return row ? { start: Number(row.start), end: Number(row.end ?? 0), failed: !!row.failed, sent: !!row.sent, turnId: row.turn_id }
    : { start: 0, end: 0, failed: false, sent: false, turnId: undefined }
}

export function mobileTurn(deps: MobileDeps, run: Run, action?: 'queue' | 'steer' | 'stop') {
  if (run.status !== 'running' || deps.supervisor.folderChangeBusy(run.id) || hasUncertainDelivery(deps.db, run.id)) return
  const { start, end, failed, sent, turnId } = turnEvents(deps.db, run.id)
  if (start <= end || failed || sent) return
  const waits = action !== 'stop' && !!listOpenPendingForRun(deps.db, run.id).length
  const queued = !!queuedFor(deps.db, run.id)
  const codexTurn = run.provider === 'codex' && typeof turnId === 'string' && turnId ? turnId : undefined
  // The Codex adapter can verify the named turn at the native write. Desktop send can fall back to a new turn.
  const steer = (action === undefined || action === 'steer') && !waits && !!codexTurn && deps.steer?.current(run.id, run.nativeRef!, codexTurn) === true
  const liveStop = deps.supervisor.interruptCurrentTurn ? deps.supervisor.currentStopTurn?.(run.id, run.nativeRef!) : undefined
  const stopTurn = liveStop === turnId ? liveStop : undefined
  return { start, codexTurn, stopTurn, wire: {
    generation: digest([run.id, run.nativeRef, run.folder, deps.controlRevision?.(), start, stopTurn]),
    queue: !!deps.supervisor.heldFor && !queued && !waits && queueRoom(deps.db),
    steer, stop: !!stopTurn, queued,
  } }
}

function approvalView(run: Run, prompt: Record<string, unknown>): Extract<PromptBody, { kind: 'approval' }> | undefined {
  const params = isRecord(prompt.params) ? prompt.params : undefined
  if (run.provider === 'codex' && params) {
    if (prompt.method === 'item/commandExecution/requestApproval') {
      const decisions = params.availableDecisions
      const allow = !!codexCommandDecision(decisions, 'accept') &&
        (params.kind == null || params.kind === 'command') && typeof params.command === 'string' && !!params.command.trim() &&
        typeof params.cwd === 'string' && !!params.cwd && params.additionalPermissions == null && params.networkApprovalContext == null
      const deny = !!codexCommandDecision(decisions, 'decline')
      return { kind: 'approval', title: 'Run a command', details: JSON.stringify(params, null, 2), allow, deny }
    }
    if (prompt.method === 'item/fileChange/requestApproval') {
      const allow = params.grantRoot == null && Array.isArray(prompt.paths) && prompt.paths.length > 0 &&
        prompt.paths.every(path => typeof path === 'string' && !!path)
      return { kind: 'approval', title: 'Change files', details: JSON.stringify({ ...params, paths: prompt.paths }, null, 2), allow, deny: true }
    }
  }
  if (run.provider === 'gemini' && prompt.method === GEMINI_PERMISSION_METHOD && params && isRecord(params.toolCall)) {
    const call = params.toolCall
    const rawInput = isRecord(call.rawInput) ? call.rawInput : undefined
    const exact = call.kind === 'execute' && typeof rawInput?.CommandLine === 'string' && !!rawInput.CommandLine.trim()
    const options = Array.isArray(params.options) ? params.options : []
    const allow = exact && options.some(o => isRecord(o) && o.kind === 'allow_once' && typeof o.optionId === 'string')
    return { kind: 'approval', title: 'Tool approval', details: JSON.stringify(call, null, 2), allow, deny: true }
  }
  if (run.provider === 'claude' && ['Read', 'Edit', 'Write'].includes(String(prompt.tool_name)) && isRecord(prompt.input) &&
      typeof prompt.input.file_path === 'string' && prompt.input.file_path && (!prompt.cwd || prompt.cwd === run.folder)) {
    const { tool_name: tool, input, cwd, blocked_path: path } = prompt
    return { kind: 'approval', title: String(tool), details: JSON.stringify({ input, cwd, path }, null, 2), allow: true, deny: true }
  }
}

export function mobilePrompt(deps: MobileDeps, run: Run) {
  const requests = listOpenPendingForRun(deps.db, run.id)
  const pending = requests[0]
  if (requests.length !== 1 || !pending || run.status !== 'running' || deps.supervisor.folderChangeBusy(run.id)) return
  const { start, end, failed, sent, turnId } = turnEvents(deps.db, run.id)
  const event = stmt(deps.db, `SELECT seq, payload FROM events WHERE run_id = ? AND type = 'request.opened'
    AND json_extract(payload, '$.providerRequestId') = ? ORDER BY seq DESC LIMIT 1`).get(run.id, pending.providerRequestId)
  if (!event) return
  const opened = JSON.parse(String(event.payload))
  if (opened.kind !== pending.kind) return
  const provider = run.provider === 'claude' ? deps.claude
    : run.provider === 'codex' ? deps.codex : run.provider === 'gemini' ? deps.gemini : undefined
  const live = provider?.currentRequest(run.id, pending.providerRequestId)
  const prompt: unknown = live?.request
  if (!live || !isRecord(prompt)) return
  if (run.provider !== 'claude' && (start <= end || failed || sent || Number(event.seq) <= start)) return
  if (run.provider === 'codex' && (!isRecord(prompt.params) || !turnId || prompt.params.turnId !== turnId ||
      prompt.params.threadId !== run.nativeRef || requestKey(prompt.params) !== pending.providerRequestId)) return
  if (run.provider === 'gemini' && (!isRecord(prompt.params) || prompt.params.sessionId !== run.nativeRef)) return
  const finish = (body: PromptBody, keys: string[] = []) => {
    const wire: MobilePrompt = { ...body, generation: digest([run.id, run.nativeRef, start, pending.id, live.generation, body, keys]) }
    if (Buffer.byteLength(JSON.stringify(wire)) <= 12_000) return { id: pending.id, nativeGeneration: live.generation, wire, keys }
  }
  if (pending.kind === 'approval') {
    const approval = approvalView(run, prompt)
    if (approval && (approval.allow || approval.deny) && displayText(approval.details)) return finish(approval)
  } else if ((run.provider === 'claude' && prompt.tool_name === 'AskUserQuestion') ||
             (run.provider === 'codex' && prompt.method === QUESTION_METHOD)) {
    const question = describePending({ kind: 'question', prompt })
    const input = run.provider === 'claude' ? prompt.input : prompt.params
    if (question.kind !== 'question' || !isRecord(input) || !Array.isArray(input.questions) ||
        question.questions.length !== input.questions.length || !question.questions.length || question.questions.length > 6) return
    const keys = question.questions.map(q => q.key)
    if (new Set(keys).size !== keys.length || keys.some(key => !questionKey(key)) || question.questions.some(q =>
      q.secret || !displayText(q.text) || !displayText(q.header) || q.options.length > 10 ||
      new Set(q.options.map(o => o.label)).size !== q.options.length ||
      q.options.some(o => !o.label.trim() || !displayText(o.label) || !displayText(o.description)))) return
    return finish({ kind: 'question', questions: question.questions.map(
      ({ text, header, options, freeText, multiSelect }) => ({ text, header, options, freeText, multiSelect })) }, keys)
  }
}

export function mobileAnswer(prompt: NonNullable<ReturnType<typeof mobilePrompt>>, action: unknown, raw: unknown): RequestAnswer | undefined {
  const { wire, keys } = prompt
  if (wire.kind === 'approval') {
    if (action === 'allowOnce' && wire.allow) return { kind: 'approval', decision: 'accept' }
    if (action === 'denyRequest' && wire.deny) return { kind: 'approval', decision: 'decline' }
  } else if (action === 'answer' && Array.isArray(raw) && raw.length === keys.length) {
    const values: [string, string][] = []
    for (const [index, question] of wire.questions.entries()) {
      const value: unknown = raw[index]
      if (!isRecord(value) || !Array.isArray(value.choices) || typeof value.text !== 'string' ||
          Object.keys(value).some(key => key !== 'choices' && key !== 'text')) return
      const typed = value.text.trim()
      const choices = value.choices.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < question.options.length)
      if (choices.length !== value.choices.length || new Set(choices).size !== choices.length ||
          (!question.multiSelect && choices.length + Number(!!typed) > 1) ||
          (typed && !question.freeText) || value.text.length > 500 || !displayText(typed) || (!typed && !choices.length)) return
      values.push([keys[index]!, [...choices.map(i => question.options[i]!.label), ...(typed ? [typed] : [])].join(', ')])
    }
    return { kind: 'question', answers: Object.fromEntries(values) }
  }
}

interface QueuedFollowUp {
  receipt: string
  start: number
  deadline: number
  sending: boolean
  wake(): void
}
interface Queue {
  waiting: Map<string, QueuedFollowUp>
  slots: Set<QueuedFollowUp>
  alarm?: NodeJS.Timeout
  at?: number
}
const queues = new WeakMap<DatabaseSync, Queue>()
export const queuedFor = (db: DatabaseSync, runId: string) => queues.get(db)?.waiting.get(runId)?.receipt
const queueRoom = (db: DatabaseSync) => (queues.get(db)?.slots.size ?? 0) < 8

function queuedTurn(db: DatabaseSync, runId: string, idle: boolean) {
  // While waiting, a newer user message invalidates the queue. During release the
  // supervisor records this very follow-up before the native-write guard runs.
  return stmt(db, `SELECT turn.start, (${latestTurnEvent('turn.completed')}) AS end, ${laterFailure} AS failed,
    CASE WHEN ?2 THEN ${laterSend} ELSE 0 END AS sent FROM (${latestTurnEvent('turn.started', 'seq AS start')}) turn`)
    .get(runId, Number(idle))
}

// One expiry alarm per host. Normal progress comes from named run changes.
function arm(queue: Queue) {
  let at = Infinity
  for (const { deadline } of queue.waiting.values()) at = Math.min(at, deadline)
  if (queue.at === at) return
  clearTimeout(queue.alarm)
  queue.at = at
  if (at === Infinity) return
  queue.alarm = setTimeout(() => {
    queue.at = undefined
    const now = Date.now()
    for (const entry of queue.waiting.values()) if (entry.deadline <= now) entry.wake()
    if (now < at) arm(queue)
  }, Math.max(0, at - Date.now())).unref()
}

export function wakeFollowUps(db: DatabaseSync, ids?: readonly string[]) {
  const waiting = queues.get(db)?.waiting
  if (!waiting?.size) return
  if (ids) for (const id of ids) waiting.get(id)?.wake()
  else for (const entry of waiting.values()) entry.wake()
}

export function dropQueuedFollowUp(db: DatabaseSync, runId: string, start: number) {
  const queue = queues.get(db)
  const queued = queue?.waiting.get(runId)
  if (!queue || queued?.start !== start) return
  const dropped = stmt(db, "UPDATE mobile_receipts SET status = 'dropped' WHERE id = ? AND status = 'queued'").run(queued.receipt)
  if (dropped.changes) {
    queue.waiting.delete(runId)
    if (!queued.sending) queue.slots.delete(queued)
    arm(queue)
  }
}

export function dropWaitingFollowUps(db: DatabaseSync) {
  for (const [id, entry] of queues.get(db)?.waiting ?? []) dropQueuedFollowUp(db, id, entry.start)
}

export function queueFollowUp(deps: MobileDeps, runId: string, receipt: string, start: number,
  active: () => boolean, current: () => Run | undefined, send: (run: Run, guard: DeliveryGuard) => Promise<boolean>) {
  const { db, supervisor } = deps
  const queue: Queue = queues.get(db) ?? { waiting: new Map(), slots: new Set() }
  queues.set(db, queue)
  const { waiting } = queue
  const deadline = Date.now() + 30 * 60_000
  let scheduled = false
  const entry = { receipt, start, deadline, sending: false, wake() {
    if (scheduled || entry.sending) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      void tick()
    })
  } }
  const update = (status: string) => stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, receipt)
  const finish = (status?: string) => {
    queue.slots.delete(entry)
    if (waiting.get(runId) !== entry) return
    waiting.delete(runId)
    arm(queue)
    if (status && active()) update(status)
  }
  const tick = async () => {
    if (waiting.get(runId) !== entry) return
    try {
      const run = current()
      if (!run || Date.now() >= deadline) return finish('dropped')
      const events = queuedTurn(db, runId, true)
      if (events?.start !== start || events.sent || events.failed ||
          (run.status !== 'running' && run.status !== 'idle')) return finish('dropped')
      if (run.status !== 'idle' || Number(events.end) <= start || supervisor.folderChangeBusy(runId) ||
          hasUncertainDelivery(db, runId) || listOpenPendingForRun(db, runId).length || supervisor.heldFor?.(runId).length) return
      entry.sending = true
      entry.deadline = Infinity
      arm(queue)
      const guard: DeliveryGuard = dispatch => {
        const next = waiting.get(runId) === entry && Date.now() < deadline ? current() : undefined
        if (!next) throw new DeliveryCancelledError('Queued follow-up expired or access changed')
        const latest = queuedTurn(db, runId, next.status === 'idle')
        if (latest?.start !== start || latest.end !== events.end || latest.failed || latest.sent ||
            hasUncertainDelivery(db, runId) || listOpenPendingForRun(db, runId).length) {
          throw new DeliveryCancelledError('Queued follow-up no longer available')
        }
        // The adapter calls the guard with true immediately before writing. Until then a
        // lost connection or expiry can safely return the draft to the phone.
        if (dispatch) update('unknown')
      }
      finish(await send(run, guard) ? 'accepted' : 'dropped')
    } catch {
      finish() // Keep a reserved receipt unknown.
    }
  }
  waiting.set(runId, entry)
  queue.slots.add(entry)
  arm(queue)
  entry.wake() // Check once after registration in case completion raced the enqueue.
}
