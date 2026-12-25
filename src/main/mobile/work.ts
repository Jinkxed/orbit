import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { isUuid } from '../../shared/guards'
import type { ManagedState } from '../../shared/managedRuns'
import type { AgentDraft } from '../../shared/portableAgents'
import type { Run, Todo } from '../../shared/types'
import { hasManagedReview } from '../managedRequests'
import { DeliveryCancelledError } from '../providers/types'
import { heldOnBoard } from '../sessions'
import { afterCommit, stmt, transaction } from '../store/db'
import { externalSessionsOfRuns } from '../store/external'
import { getRun, lastEventSeq } from '../store/runs'
import { recentShiftRuns } from '../store/shifts'
import { closeTodo, createTodo, openTodoPage } from '../store/todos'
import { excerpt, recordedText } from './exploreArtifacts'
import { selected, targetOf, type MobileDeps } from './run'

const taskLimit = 1000
const pageSize = 16
const shiftLimit = 6
const shiftItemLimit = 4
const agentLimit = 12
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const status = (status: string) => ({ status })
function safeText(text: string, limit: number) {
  const visible = recordedText(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return visible.length > limit ? excerpt(visible, limit - 1) + '…' : visible
}

function taskText(value: unknown) {
  if (typeof value !== 'string' || value.length > taskLimit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return
  return value.replace(/\r\n?/g, '\n').trim() || undefined
}

function taskDraft(text: string) {
  const draft = taskText(text)
  return draft && !/^[!/]/.test(draft) ? draft : undefined
}

interface StartScope {
  projectRuns(folder: string): Run[]
  model(provider: string, model: string): string | undefined
}

export function mobileWork(deps: MobileDeps, active: () => boolean, cardId: (run: Run) => string, startScope: () => StartScope) {
  const { db, work } = deps
  const epoch = randomUUID()
  const revision = () => [epoch, deps.controlRevision?.()]
  const permitted = () => active() && deps.interactive?.() === true

  function eligibleRun(id: string | null | undefined) {
    if (!id) return
    const run = getRun(db, id)
    const target = run && targetOf(run, true)
    return run && target && selected(deps, target, run, true) &&
      !heldOnBoard(deps, run, externalSessionsOfRuns(db, [id]).get(id) ?? null) ? run : undefined
  }

  function session(id: string | null | undefined) {
    const run = eligibleRun(id)
    return run && cardId(run)
  }

  function taskGeneration(todo: Todo) {
    return digest([revision(), todo.id, todo.lastEvent?.id, todo.state, todo.sent?.runId, todo.source?.runId])
  }

  function taskRow(todo: Todo) {
    const source = eligibleRun(todo.source?.runId)
    const sourceSession = source && source.nativeRef === todo.source?.nativeRef && source.provider === todo.source?.provider
      ? cardId(source) : undefined
    const text = safeText(todo.text, 600)
    return { id: todo.id, text, dueOn: todo.dueOn, generation: taskGeneration(todo),
      canDraft: !!taskDraft(todo.text), session: session(todo.sent?.runId) ?? sourceSession,
      linked: !!(todo.sent || todo.source) }
  }

  function shiftPage() {
    const runs = recentShiftRuns(db, shiftLimit + 1, shiftItemLimit + 1)
    return { status: 'ok', more: runs.length > shiftLimit, shifts: runs.slice(0, shiftLimit).map(({ run, active }) => ({
      id: run.id, title: safeText(run.name, 100), startedAt: run.startedAt,
      state: run.stopped ? 'stopped' : active ? 'active' : 'finished',
      more: run.items.length > shiftItemLimit,
      items: run.items.slice(0, shiftItemLimit).map(item => {
        const link = session(item.runId)
        return { id: item.id, title: safeText(item.task, 220), state: item.phase, check: item.check?.result,
          brief: link && item.summary ? safeText(item.summary, 350) : undefined, session: link, linked: !!item.runId }
      }),
    })) }
  }

  function agentRow(draft: AgentDraft, managed: NonNullable<MobileDeps['work']>['managed'], scope: StartScope, displayed?: ManagedState) {
    const ref = { id: draft.id, revision: draft.revision }
    const base = { id: ref.id, title: safeText(draft.definition.name, 120) }
    if (draft.imported || draft.definition.schemaVersion !== 2) return { wire: { ...base, state: 'reference' } }
    const state = displayed ?? managed.state(ref)
    const binding = state.binding
    const current = eligibleRun(state.runId)
    const card = current && cardId(current)
    const reviewOnMac = current && !current.stopping && (hasManagedReview(db, current.id) ||
      !!(current.nativeRef && deps.approvals?.forSession(current.provider, current.nativeRef).length))
    const model = binding && scope.model(binding.provider, binding.model)
    const witnesses = binding && !state.runId ? scope.projectRuns(binding.folder) : []
    // A saved session must still be reachable by Home. A first run can only
    // use a project Home already offers and the exact locally approved model.
    const canRun = state.canRun && binding?.approved && model && (state.runId ? current : witnesses.length > 0)
    const generation = canRun && binding ? digest([revision(), ref, binding.token, state.history[0]?.id,
      card, current && lastEventSeq(db, current.id), model]) : undefined
    const wire = {
      ...base, generation,
      state: !binding ? (state.error ? 'unavailable' : 'unconfigured') : !binding.approved ? 'needsReview' :
        state.busy ? 'busy' : generation ? 'ready' : 'unavailable',
      needsYou: current && (reviewOnMac || state.needsYou),
      detail: reviewOnMac ? 'Review on Mac' : current && state.status ? safeText(state.status, 80) : undefined,
      project: generation && binding ? safeText(basename(binding.folder), 80) : undefined,
      model: generation ? model : undefined, scheduled: binding?.enabled, session: card, linked: !!state.runId,
      attempts: state.history.slice(0, 3).map(a => ({
        id: a.id, at: a.at, state: a.outcome, trigger: a.trigger, session: session(a.runId), linked: !!a.runId,
      })),
    }
    return { wire, binding, current, witnesses }
  }

  function agentsPage(managed: NonNullable<MobileDeps['work']>['managed']) {
    const { drafts, more, incomplete, states } = managed.mobileList(agentLimit)
    const scope = startScope()
    return { status: 'ok', agents: drafts.map(draft => agentRow(draft, managed, scope, states.get(draft.id)).wire), more, incomplete }
  }

  function receipt(id: string, hash?: string) {
    const prior = stmt(db, 'SELECT hash, status FROM mobile_receipts WHERE id=?').get(id)
    if (!prior) return
    return status(hash && prior.hash !== hash ? 'conflict' : String(prior.status))
  }

  const reserve = (id: string, hash: string, value: string) =>
    stmt(db, 'INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,?)').run(id, hash, value)

  return async (raw: Record<string, unknown>) => {
    if (!work) return status('unsupported')
    if (!permitted()) return status('locked')
    const { action, id, text, offset, workSection, workTarget, generation, confirmed } = raw
    const only = (...fields: string[]) => Object.keys(raw).every(key => key === 'action' || fields.includes(key))
    try {
      if (action === 'work') {
        const start = offset ?? 0
        if (workSection === 'tasks' && only('workSection', 'offset') &&
            typeof start === 'number' && Number.isSafeInteger(start) && start >= 0) {
          const rows = openTodoPage(db, pageSize + 1, start)
          return { status: 'ok', tasks: rows.slice(0, pageSize).map(taskRow), more: rows.length > pageSize }
        }
        if (workSection === 'shifts' && only('workSection')) return shiftPage()
        if (workSection === 'agents' && only('workSection')) return agentsPage(work.managed)
        return status('invalid')
      }

      if (action === 'workTaskDraft') {
        if (!isUuid(workTarget) || !only('workTarget', 'generation')) return status('invalid')
        const todo = openTodoPage(db, 1, 0, workTarget)[0]
        if (!todo || taskGeneration(todo) !== generation) return status('stale')
        const draft = taskDraft(todo.text)
        return draft ? { status: 'ok', workDraft: draft } : status('unavailable')
      }
      if (!isUuid(id)) return status('invalid')
      // This namespace cannot address a Home thread or a single-session receipt.
      const key = 'work/' + createHash('sha512').update(id.toLowerCase()).digest('base64url')
      if (action === 'workReceipt') return only('id') ? receipt(key) ?? status('missing') : status('invalid')
      const hash = digest([action, text, workTarget, generation])
      const commitTask = (change: () => void) => transaction(db, () => {
        change()
        reserve(key, hash, 'accepted')
        afterCommit(db, () => work.todosChanged())
        return status('accepted')
      })
      if (action === 'workTaskAdd') {
        const captured = taskText(text)
        if (!captured || !only('id', 'text')) return status('invalid')
        return receipt(key, hash) ?? commitTask(() => { createTodo(db, { text: captured, by: 'chad', origin: 'manual' }) })
      }
      if (!isUuid(workTarget) || typeof generation !== 'string' || generation.length !== 43) return status('invalid')
      if (action === 'workTaskDone') {
        if (!only('id', 'workTarget', 'generation')) return status('invalid')
        const prior = receipt(key, hash)
        if (prior) return prior
        const todo = openTodoPage(db, 1, 0, workTarget)[0]
        if (!todo || taskGeneration(todo) !== generation) return status('stale')
        return commitTask(() => { closeTodo(db, workTarget, 'chad', 'closed') })
      }
      if (action !== 'workAgentRun' || confirmed !== true || !only('id', 'workTarget', 'generation', 'confirmed')) return status('invalid')
      const prior = receipt(key, hash)
      if (prior) return prior

      let draft: AgentDraft
      try { draft = work.managed.mobileDraft(workTarget) } catch { return status('stale') }
      const { wire, current, binding, witnesses } = agentRow(draft, work.managed, startScope())
      if (!binding || generation !== wire.generation) return status('stale')
      const original = deps.controlRevision?.()
      const sameGrant = () => permitted() && deps.controlRevision?.() === original
      const priorCard = current && cardId(current)
      const witnessIds = new Set(witnesses?.map(run => run.id))
      let dispatching = false
      const refuse = () => { throw new DeliveryCancelledError('Mobile access changed') }
      const guard = (dispatch?: boolean) => {
        if (!sameGrant()) refuse()
        const scope = startScope()
        const run = eligibleRun(current?.id)
        const eligible = current ? run && cardId(run) === priorCard
          : scope.projectRuns(binding.folder).some(run => witnessIds.has(run.id))
        if (!eligible || !scope.model(binding.provider, binding.model)) refuse()
        if (dispatch) dispatching = true
      }
      reserve(key, hash, 'unknown')
      let outcome = 'accepted'
      try {
        await work.managed.runNow({ id: draft.id, revision: draft.revision }, binding.token, guard)
      } catch {
        outcome = dispatching ? 'unknown' : 'failed'
      }
      if (!active()) return status('denied')
      try { stmt(db, 'UPDATE mobile_receipts SET status=? WHERE id=?').run(outcome, key) }
      catch { outcome = 'unknown' }
      return sameGrant() ? status(outcome) : status('locked')
    } catch {
      return status('failed')
    }
  }
}
