import { CODEX_COMMANDS } from '../../shared/commands'
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY, parseAgentDefault, parseHidden } from '../../shared/agents'
import type { UserMessage } from '../../shared/attachments'
import { DELEGATION_KEY, type DelegationLimits, type DelegationRole, delegationRoles, delegationRunKey, isDelegationStrategy, parseDelegation } from '../../shared/delegation'
import { catalog, controllable, effectiveModelVisibility, modelKey, modelShown, MODELS_SHOWN_KEY, parseShown } from '../../shared/models'
import { runLink } from '../../shared/orbitLinks'
import { DELEGATION_OPENER } from '../../shared/orbitContext'
import { onUnlessOff } from '../../shared/onOff'
import { OPENROUTER_SHOWN_KEY } from '../../shared/openrouter'
import { isActive } from '../../shared/status'
import { CLI_PROVIDERS, isCliProvider, type AgentChoice, type Provider, type Run } from '../../shared/types'
import { standardRates } from '../cost/prices'
import { stmt } from '../store/db'
import { getRun } from '../store/runs'
import { getSetting } from '../store/settings'
import { PARENT_TOOL, SEND_TOOL, START_TOOL, WAIT_TOOL } from './mcp'

const STRATEGY = {
  conservative: 'Do most work yourself. Delegate only substantial, independent, clearly specified subtasks where savings outweigh starting a worker.',
  balanced: [
    'Own the main work and closely related decisions. Delegate substantial, independent tasks only when that improves quality, saves time or reduces total cost after sharing context and checking results.',
    `Prefer parallel work. Start workers with wait=false and continue independent work yourself. Avoid duplicate investigation. Use ${WAIT_TOOL} when you need a result to proceed. Collect and verify results before finishing.`,
    'Use an eligible independent reviewer when it adds value. Always follow project review requirements. Respect the user’s scope and permissions.',
  ].join(' '),
  economy: 'Give one lower-cost worker the full execution loop, including tools, tests and fixes. Minimize your own investigation. Intervene for blockers and final verification.',
}

type Role = Exclude<DelegationRole, 'lead'>
interface Worker { lead_id: string; seq: number; role: Role; corrected: number }

function worker(db: DatabaseSync, id: string): Worker | undefined {
  return stmt(db, 'SELECT * FROM delegation_workers WHERE run_id = ?').get(id) as Worker | undefined
}

interface Turn { seq: number; requestSeq: number }

function turn(db: DatabaseSync, id: string): Turn | undefined {
  return stmt(db, 'SELECT seq, coalesce(request_seq, seq) AS requestSeq FROM delegation_turns WHERE run_id = ?').get(id) as Turn | undefined
}

interface Availability {
  providerShown?: (provider: Provider) => boolean
  routerAvailable?: () => boolean
}

function policy(db: DatabaseSync, run: Run, { providerShown, routerAvailable }: Availability) {
  if (run.origin !== 'orbit' || !controllable(run)) return null
  const override = getSetting(db, delegationRunKey(run.id))
  const settings = parseDelegation(getSetting(db, DELEGATION_KEY))
  const strategy = isDelegationStrategy(override) ? override : settings.strategy
  const roles = (id: string, provider: Run['provider']) => delegationRoles(settings, modelKey(id, provider))
  if (strategy === 'off' || !roles(run.model, run.provider).includes('lead')) return null
  const hidden = providerShown ? CLI_PROVIDERS.filter((p) => !providerShown(p)) : parseHidden(getSetting(db, HIDDEN_KEY))
  const geminiDefault = getSetting(db, AGENT_PREFERRED_KEY) === 'gemini' ? parseAgentDefault(getSetting(db, AGENT_DEFAULT_KEY))?.model : undefined
  const shown = effectiveModelVisibility(parseShown(getSetting(db, MODELS_SHOWN_KEY)), hidden.includes('claude'), hidden.includes('gemini'), geminiDefault)
  const router = routerAvailable?.() && onUnlessOff(getSetting(db, OPENROUTER_SHOWN_KEY))
  const offered = catalog().filter((m) => isCliProvider(m.provider) && m.provider !== 'copilot' && modelShown(m, shown) &&
    (m.route ? settings.crossProvider && router : !hidden.includes(m.provider)))
  if (!offered.some((m) => m.id === run.model && m.provider === run.provider)) return null
  const models = offered.flatMap((m) => {
    if (!isCliProvider(m.provider) || (!settings.crossProvider && m.provider !== run.provider)) return []
    const allowed = roles(m.id, m.provider).filter((role) => role !== 'lead')
    if (!allowed.length) return []
    const rate = standardRates(m.provider, m.id)
    return [{ provider: m.provider, model: m.id, roles: allowed, ...(rate && { usdPerMillion: [rate.input, rate.output] }) }]
  })
  return { strategy, models, selfReview: roles(run.model, run.provider).includes('review'), limits: settings.limits }
}

type Plan = NonNullable<ReturnType<typeof policy>>

function eligible(plan: Plan, choice: Pick<Run, 'provider' | 'model'>, role: Role) {
  return plan.models.some((m) => m.provider === choice.provider && m.model === choice.model && m.roles.includes(role))
}

// A repair belongs to the original request. Only the lead knows which assignment produced a failure.
function repairInstructions(db: DatabaseSync, lead: Run, requestSeq: number, plan: Plan): string {
  const executors = stmt(db, "SELECT run_id FROM delegation_workers WHERE lead_id = ? AND seq = ? AND role = 'execute' AND corrected < ?")
    .all(lead.id, requestSeq, plan.limits.followUps).flatMap(({ run_id }) => {
      const run = getRun(db, String(run_id))
      const link = run && runLink(run)
      return run && link && run.status === 'idle' && eligible(plan, run, 'execute') ? [link] : []
    })
  const route = executors.length
    ? `Send the failed check to the executor responsible via ${SEND_TOOL} with wait=true. Eligible original executors: ${executors.join(', ')}. If ownership is unclear or delivery is refused, fix it yourself. If delivery is uncertain, check the worker before editing.`
    : 'No original executor is available for a correction. Fix the failure yourself.'
  return `This is the same shift request and worker budget. ${route} Do not start a new executor. Verify the repair before finishing.`
}

/** Provider commands take their arguments verbatim. A Codex skill is an ordinary prompt. */
export function providerCommand(run: Run, { command }: UserMessage): boolean {
  return !!command && (run.provider !== 'codex' || CODEX_COMMANDS.some((c) => c.name === command.name))
}

/** Attach to the provider's copy only, on actual delivery. A steer continues the same budget. */
export function delegationMessage(db: DatabaseSync, run: Run, message: UserMessage, seq: number, availability: Availability): UserMessage {
  if (providerCommand(run, message)) return message
  const child = worker(db, run.id)
  if (child) return withPolicy(message, [
    `You are the ${child.role === 'review' ? 'independent reviewer (inspect and report findings, do not change files)' : 'executor'} for a bounded assignment. Do the work yourself. Never delegate or message the lead. End with concise evidence, paths, checks and remaining gaps. The lead receives your answer.`,
    ...(message.composerRequest ? [`If the user directly asks you to start a new parent or independent session, use ${PARENT_TOOL} and return its link. This is a user handoff, separate from delegation.`] : []),
  ])
  const active = turn(db, run.id)
  const plan = policy(db, run, availability)
  // A shift linked to a source thread is still its own lead. Ordinary side sessions never lead.
  const session = plan && stmt(db, `SELECT parent_ref, EXISTS (SELECT 1 FROM shift_items WHERE run_id = r.id) AS shift
    FROM runs r WHERE r.id = ?`).get(run.id)
  const requestSeq = message.shiftRepair ? active?.requestSeq : seq
  if (!plan || (session?.parent_ref && !session.shift) || requestSeq === undefined || requestSeq < 0) {
    if (active === undefined) return message
    stmt(db, 'DELETE FROM delegation_turns WHERE run_id = ?').run(run.id)
    return withPolicy(message, ['Automatic delegation is off. Do the work directly unless the user explicitly requests side sessions.'])
  }
  stmt(db, 'INSERT OR REPLACE INTO delegation_turns(run_id, seq, request_seq) VALUES (?, ?, ?)').run(run.id, seq, requestSeq)
  const balanced = plan.strategy === 'balanced' && !message.shiftRepair
  const models = message.shiftRepair
    ? plan.models.filter((m) => m.roles.includes('review')).map((m) => ({ ...m, roles: ['review'] }))
    : plan.models
  return withPolicy(message, [
    message.shiftRepair ? repairInstructions(db, run, requestSeq, plan) : `The user enabled ${plan.strategy} automatic delegation in Orbit. ${STRATEGY[plan.strategy]}`,
    ...(session?.shift ? ["Keep workers in this task's folder. Wait for their results and finish review before ending your turn."] : []),
    `Use only Orbit ${START_TOOL} for delegation, never native subagents. Give automatic workers an exact provider, model and role (execute or review). Supply a self-contained prompt with scope, constraints and checks. Share only necessary context. Never assign overlapping writes.`,
    ...(!session?.shift && !message.shiftRepair ? ['When the user names a model, family or provider for a side session, pass that name as model and any project they named as folder: their words approve it, and this policy does not apply to it.'] : []),
    limitsText(plan.limits),
    ...(message.shiftRepair ? [] : ['Prefer the least costly capable executor.']),
    ...(balanced ? [] : [
      'Define acceptance criteria and important edge cases first. Keep trivial, tightly coupled or already cached work local. Avoid duplicating worker context.',
      `Use wait=true or ${WAIT_TOOL}.`,
      ...(message.shiftRepair ? [] : [`Return failed checks to the same executor via ${SEND_TOOL}, then resolve or report blockers yourself.`]),
      plan.selfReview ? 'Independently verify the result against the original request before answering.' : 'For delegated work use an eligible review worker to independently check the result before answering. If none is available, work directly.',
    ]),
    'Allowed new workers with standard input/output USD per million tokens where known. If none fit, work directly. ' + JSON.stringify(models),
  ])
}

const times = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const NO_FOLLOW_UPS = 'Workers take no follow-ups.'

/** The worker limits as the lead reads them. */
function limitsText({ total, concurrent, followUps }: DelegationLimits): string {
  const follow = followUps
    ? `Each worker can receive ${times(followUps, 'follow-up', 'follow-ups')} via ${SEND_TOOL}: redirect or correct a worker that way rather than starting a new one.`
    : NO_FOLLOW_UPS
  return `At most ${times(concurrent, 'concurrent worker', 'concurrent workers')} and ${total} total per request. ${follow}`
}

function withPolicy(message: UserMessage, lines: string[]): UserMessage {
  return { ...message, text: [message.text, DELEGATION_OPENER.trimEnd(), ...lines, '</orbit_context>'].join('\n\n') }
}

// A provider that may silently queue or fold a steer cannot tell us which request owns the
// following turn. Use Orbit's ordered outbox so each such follow-up gets exactly one new budget.
export function queueDelegatedReply(db: DatabaseSync, run: Run): boolean {
  if (run.provider !== 'claude' && run.provider !== 'gemini') return false
  const seq = turn(db, run.id)?.seq
  return seq !== undefined && seq !== -1
}

/** A worker can spend time preparing its CLI after its launch was approved. */
export function workerStartGuard(db: DatabaseSync, run: Run, availability: Availability, signal?: AbortSignal) {
  const child = worker(db, run.id)
  if (!child) return undefined
  return () => {
    const parent = getRun(db, child.lead_id)
    if (!parent) throw new Error('The lead is gone.')
    authorizeWorker(db, parent, run, child.role, availability, signal, run.id, true)
  }
}

/** Enforced inside the card's serialized start/send, again when the new run is committed. */
/** `starting`: the check of `targetId`'s own start (workerStartGuard), which spends no follow-up. */
export function authorizeWorker(
  db: DatabaseSync, lead: Run, choice: Pick<AgentChoice, 'model' | 'provider'>, requested: unknown, availability: Availability,
  signal?: AbortSignal, targetId?: string, starting = false,
) {
  assertNotWorker(db, lead.id)
  const active = turn(db, lead.id)
  const seq = active?.seq
  const previous = targetId ? worker(db, targetId) : undefined
  if (seq === -1 && !isActive(lead.status)) throw new Error('The lead is no longer working on this request.')
  if (!active || seq === -1) {
    // A role-free send to our own former worker has the same reach as a role-free start.
    // Never turn an automatic launch or a shift repair into an ordinary side session.
    if (requested !== undefined || (previous && (previous.lead_id !== lead.id || active ||
        !isActive(lead.status) || lead.stopping || signal?.aborted ||
        stmt(db, 'SELECT 1 FROM shift_items WHERE run_id = ?').get(lead.id))))
      throw new Error('Automatic delegation is off for this request.')
    return null
  }
  if (signal?.aborted || !isActive(lead.status) || lead.stopping) throw new Error('The lead is no longer working on this request.')
  const role = previous?.role ?? requested ?? 'execute'
  if (role !== 'execute' && role !== 'review') throw new Error('Use the execute or review role.')
  const plan = policy(db, lead, availability)
  if (!plan || !eligible(plan, choice, role)) {
    throw new Error(`This model is not enabled for ${role} on this request. Use an allowed model or complete the work yourself.`)
  }
  const requestSeq = active.requestSeq
  if (!targetId && seq !== requestSeq && role === 'execute') throw new Error('Send the repair to the original executor or fix it yourself.')
  if (targetId) {
    if (!previous || previous.lead_id !== lead.id || previous.seq !== requestSeq) {
      throw new Error('Only workers from this request take follow-ups.')
    }
    if (!starting && previous.corrected >= plan.limits.followUps) {
      const taken = plan.limits.followUps ? `This worker already took ${times(plan.limits.followUps, 'follow-up', 'follow-ups')}, the most for one request.` : NO_FOLLOW_UPS
      throw new Error(`${taken} Finish with its result or do the rest yourself.`)
    }
  } else {
    const count = stmt(db, 'SELECT count(*) AS n FROM delegation_workers WHERE lead_id = ? AND seq = ?').get(lead.id, requestSeq)
    if (Number(count?.n) >= plan.limits.total) throw new Error(`${plan.limits.total} workers already started for this request, the most for one. Finish with the available results.`)
  }
  return { seq: requestSeq, turnSeq: active.seq, role, limits: plan.limits }
}

export function isDelegatedWorker(db: DatabaseSync, runId: string) {
  return !!worker(db, runId)
}

export function assertNotWorker(db: DatabaseSync, runId: string): void {
  if (isDelegatedWorker(db, runId)) throw new Error('A delegated worker cannot start side sessions or message another session. Return your result to the lead.')
}
