import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ManagedProject, ManagedRequest } from '../shared/managedRuns'
import type { StartProposal } from '../shared/types'

export type Pending = {
  view: ManagedRequest
  caller: ManagedProject
  project: ManagedProject
  destination: ManagedProject
  token: string | null
  replaceToken?: string
  finishedAttempt?: string
  resolve(result: string): void
  cancel(): void
  cleanup(): void
  expiresAt: number
}

// These approvals live only as long as their MCP calls. Never persist them as provider
// requests or give the board an id that could be used for one-click approval.
const requests = new WeakMap<DatabaseSync, Map<string, Pending>>()

export function managedRequests(db: DatabaseSync) {
  let pending = requests.get(db)
  if (!pending) {
    pending = new Map()
    requests.set(db, pending)
  }
  return pending
}

/** How a start proposal ended: the user's answer, its call ending first, or its time running out. */
export type ProposalOutcome = 'accepted' | 'dismissed' | 'cancelled' | 'expired'

interface Proposal {
  view: StartProposal
  expiresAt: number
  settle(outcome: ProposalOutcome): void
}

// Side session starts the user has yet to approve, by run, each living only as long as its start_side_session call.
const proposals = new WeakMap<DatabaseSync, Map<string, Map<string, Proposal>>>()
// What tells the windows and waits that a run's composer requests changed (ipc wires it as for managed requests).
const listeners = new WeakMap<DatabaseSync, (runId: string) => void>()

export function onComposerRequests(db: DatabaseSync, changed: (runId: string) => void): void {
  listeners.set(db, changed)
}

function proposalsOf(db: DatabaseSync, runId: string): Map<string, Proposal> | undefined {
  return proposals.get(db)?.get(runId)
}

function removeProposal(db: DatabaseSync, runId: string, id: string, outcome: ProposalOutcome): boolean {
  const open = proposalsOf(db, runId)
  const proposal = open?.get(id)
  if (!open || !proposal) return false
  open.delete(id)
  if (!open.size) proposals.get(db)?.delete(runId)
  proposal.settle(outcome)
  listeners.get(db)?.(runId)
  return true
}

/**
 * Shows the user a side session start to approve in run `runId`'s composer, and resolves with how it ended: the user's
 * click or typed answer, the call ending (`signal`), or `lifetimeMs` passing.
 */
export function proposeStart(
  db: DatabaseSync, runId: string, view: Omit<StartProposal, 'id'>, lifetimeMs: number, signal?: AbortSignal,
): Promise<ProposalOutcome> {
  signal?.throwIfAborted()
  const id = randomUUID()
  return new Promise((resolve) => {
    const cancel = () => removeProposal(db, runId, id, 'cancelled')
    const timer = setTimeout(() => removeProposal(db, runId, id, 'expired'), lifetimeMs)
    timer.unref?.()
    const settle = (outcome: ProposalOutcome) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      resolve(outcome)
    }
    let byRun = proposals.get(db)
    if (!byRun) proposals.set(db, byRun = new Map())
    let open = byRun.get(runId)
    if (!open) byRun.set(runId, open = new Map())
    open.set(id, { view: { id, ...view }, expiresAt: Date.now() + lifetimeMs, settle })
    signal?.addEventListener('abort', cancel, { once: true })
    listeners.get(db)?.(runId)
  })
}

/** The start proposals waiting on the user in run `runId`, oldest first. */
export function startProposals(db: DatabaseSync, runId: string): StartProposal[] {
  const now = Date.now()
  return [...(proposalsOf(db, runId)?.values() ?? [])].filter((p) => p.expiresAt > now).map((p) => p.view)
}

/** Answers one start proposal as the user decided; false when it already ended. */
export function answerStartProposal(db: DatabaseSync, runId: string, id: string, accept: boolean): boolean {
  return removeProposal(db, runId, id, accept ? 'accepted' : 'dismissed')
}

// Stop can abandon a turn while its MCP connection remains open.
export function cancelManagedReview(db: DatabaseSync, runId: string): void {
  requests.get(db)?.get(runId)?.cancel()
  for (const id of [...(proposalsOf(db, runId)?.keys() ?? [])]) removeProposal(db, runId, id, 'cancelled')
}

/** Whether run `runId` waits on the user in its composer: a managed agent request or a side session start to approve. */
export function hasManagedReview(db: DatabaseSync, runId: string): boolean {
  const request = requests.get(db)?.get(runId)
  return (!!request && request.expiresAt > Date.now()) || startProposals(db, runId).length > 0
}
