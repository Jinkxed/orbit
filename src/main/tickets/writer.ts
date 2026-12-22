import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { isUuid } from '../../shared/guards'
import { isCliProvider } from '../../shared/types'
import { errorMessage } from '../../shared/errors'
import type { TrackerConnection } from '../../shared/trackerPermissions'
import { isTicketStateType, TICKET_DESCRIPTION_MAX, type Found } from '../../shared/tickets'
import type { SessionRef } from '../store/scans'
import { stmt, transaction } from '../store/db'
import { recordTickets } from '../store/tickets'
import { getRun, newestRunOf } from '../store/runs'
import { sessionCostSnapshot, type ReadUsage } from '../sessionTools/tools'
import { serialByKey } from '../serial'
import { effectiveTrackerPolicy, REFUSAL } from './policy'
import { linearClient, type LinearClient, type LinearIdentity, type LinearIssue } from './linear'
import { ticketEstimate } from './report'

interface ConnectionRow {
  id: string
  workspace_id: string
  account_id: string
  workspace: string
  account: string
  encrypted_key: Uint8Array
}

interface Ownership {
  session_key: string
  folder: string
  connection_id: string
  team_id: string
  cost_revision: string | null
  completion_claimed: number
  report_status: string | null
}

type WriteApproval = { action: 'create' | 'close'; workspace: string; account: string; team: string; ticket: string; description?: string; includesEstimate: boolean }

interface WriterOptions {
  db: DatabaseSync
  seal(key: string): Uint8Array
  unseal(key: Uint8Array): string
  client?(key: string): LinearClient
  confirm(request: WriteApproval, signal?: AbortSignal): Promise<boolean>
  readUsage: ReadUsage
  changed?(refs: SessionRef[]): void
}

const CLOSED_STATES = new Set(['completed', 'canceled', 'duplicate'])

const REVOKED = 'Orbit tracker permission or the Linear connection changed before the write. The pending write was stopped.'
const OWNERSHIP = 'Orbit can only complete and report on an issue created through its native Linear tool by this session in this destination.'

function checkIssue(issue: LinearIssue, team: string, account: string, issueId = issue.id) {
  if (issue.id !== issueId || issue.team !== team || issue.creator !== account) throw new Error('Linear issue identity, team, or creator did not match the authorized operation.')
}

export function createTrackerWriter({ db, seal, unseal, client = linearClient, confirm, readUsage, changed }: WriterOptions) {
  const serial = serialByKey<string>()
  let connectionChange = 0
  const connection = () => stmt(db, 'SELECT * FROM tracker_linear_connection WHERE slot = 1').get() as unknown as ConnectionRow | undefined

  async function connect(raw: unknown): Promise<TrackerConnection> {
    if (typeof raw !== 'string' || !/^[a-zA-Z0-9_-]{12,200}$/.test(raw.trim())) throw new Error('Enter a Linear personal API key.')
    const key = raw.trim()
    const encrypted = seal(key)
    const turn = ++connectionChange
    const identity: LinearIdentity = await client(key).identity()
    if (turn !== connectionChange) throw new Error('The Linear connection changed while it was being verified.')
    stmt(db, `INSERT OR REPLACE INTO tracker_linear_connection
      (slot, id, workspace_id, workspace, account_id, account, encrypted_key) VALUES (1, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), identity.workspaceId, identity.workspace, identity.accountId, identity.account, encrypted)
    return { workspace: identity.workspace, account: identity.account }
  }

  function disconnect(): void {
    connectionChange++
    stmt(db, 'DELETE FROM tracker_linear_connection WHERE slot = 1').run()
  }

  function status(): TrackerConnection | null {
    const saved = connection()
    return saved ? { workspace: saved.workspace, account: saved.account } : null
  }

  async function completedStates(raw: unknown) {
    if (!isUuid(raw)) throw new Error('Enter a Linear team UUID.')
    const saved = connection()
    if (!saved) throw new Error('Connect Linear before loading statuses.')
    const result = await client(unseal(saved.encrypted_key)).completedStates(raw.toLowerCase())
    if (connection()?.id !== saved.id) throw new Error(REVOKED)
    return result
  }

  async function write(runId: string, action: 'create' | 'close', args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const run = getRun(db, runId)
    const nativeRef = run?.nativeRef
    if (!run || !nativeRef || !isCliProvider(run.provider)) throw new Error('This session is not attached to a provider.')
    const session = { provider: run.provider, nativeRef }
    const sessionKey = sessionRefKey(run.provider, nativeRef)
    const initial = effectiveTrackerPolicy(db, run.folder, session, runId)
    if (initial.refused) throw new Error(REFUSAL)
    const decision = initial.rules[action]
    if (decision === 'deny') throw new Error('Orbit tracker permission is set to Deny for this action.')
    const target = initial.destination?.linear
    if (!target) throw new Error('Orbit has no native Linear destination for this project folder.')
    const saved = connection()
    if (!saved) throw new Error('Orbit has no authorized native Linear connection. Connect in Tracker Permissions.')
    const stillAuthorized = () => {
      signal?.throwIfAborted()
      const current = effectiveTrackerPolicy(db, run.folder, session, runId)
      if (current.refused) throw new Error(REFUSAL)
      const currentRun = getRun(db, runId)
      if (currentRun?.nativeRef !== nativeRef || currentRun.folder !== run.folder ||
          connection()?.id !== saved.id || current.revision !== initial.revision) {
        throw new Error(REVOKED)
      }
    }
    const canShare = initial.rules.cost === 'allow' && initial.rules.comment === 'allow'

    const ticketFact = (issue: LinearIssue, description?: string): Found => ({
      uuid: issue.id, at: Date.now(), createdAt: null,
      ticket: {
        id: issue.identifier, title: issue.title, description: description?.slice(0, TICKET_DESCRIPTION_MAX) || null,
        url: issue.url, status: issue.stateName, statusType: isTicketStateType(issue.stateType) ? issue.stateType : null,
        updatedAt: issue.updatedAt,
      },
    })
    const key = unseal(saved.encrypted_key)
    const linear = client(key)
    const verifyIdentity = async () => {
      const identity = await linear.identity(signal)
      if (identity.accountId !== saved.account_id || identity.workspaceId !== saved.workspace_id) {
        throw new Error('Linear returned a different account or workspace. Check the connection in Tracker Permissions.')
      }
      return identity
    }
    if (action === 'create') {
      const { title, description } = args
      if (typeof title !== 'string' || !title.trim() || title.length > 160 || /[\u0000-\u001f\u007f]/.test(title) ||
          (description !== undefined && (typeof description !== 'string' || description.length > 8000))) {
        throw new Error('Enter a ticket title of up to 160 characters and an optional description of up to 8,000 characters.')
      }
      const identity = await verifyIdentity()
      const team = await linear.verifyDestination(target.team, target.completed, signal)
      stillAuthorized()
      if (decision === 'ask' && !await confirm({ ...identity, action, team, ticket: title, description, includesEstimate: false }, signal)) {
        throw new Error('The user declined or dismissed Orbit’s tracker approval.')
      }
      stillAuthorized()
      const issue = await linear.create(target.team, title.trim(), description ?? '', signal)
      checkIssue(issue, target.team, saved.account_id)
      // If settings changed while the creation was in flight, ownership may still be saved, with reporting disabled by its old revision.
      const updated: SessionRef[] = []
      transaction(db, () => {
        stmt(db, `INSERT INTO tracker_linear_issues
          (issue_id, session_key, folder, connection_id, team_id, cost_revision) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(issue.id, sessionKey, run.folder, saved.id, target.team, canShare ? initial.revision : null)
        recordTickets(db, run.provider, nativeRef, { created: [ticketFact(issue, description)], seen: [] }, Date.now(), updated)
      })
      if (updated.length) changed?.(updated)
      return `Created ${issue.identifier} (${issue.id}) in ${team}. Use this issue UUID with Orbit’s native completion tool.`
    }

    const rawId = args.issueId
    if (!isUuid(rawId)) throw new Error('Use the issue UUID returned by Orbit’s native Linear creation tool.')
    const issueId = rawId.toLowerCase()
    return serial(issueId, async () => {
      stillAuthorized()
      const ownership = stmt(db, 'SELECT * FROM tracker_linear_issues WHERE issue_id = ?').get(issueId) as unknown as Ownership | undefined
      if (!ownership || ownership.session_key !== sessionKey || ownership.folder !== run.folder ||
          ownership.connection_id !== saved.id || ownership.team_id !== target.team) throw new Error(OWNERSHIP)
      if (ownership.completion_claimed) return ownership.report_status ?? 'A previous completion has an unconfirmed outcome. Check Linear. Orbit will not repeat the write.'
      const report = canShare && ownership.cost_revision === initial.revision
      const identity = await verifyIdentity()
      const team = await linear.verifyDestination(target.team, target.completed, signal)
      const before = await linear.read(issueId, signal)
      checkIssue(before, target.team, saved.account_id, issueId)
      if (CLOSED_STATES.has(before.stateType)) {
        throw new Error('This issue was already closed in Linear. Orbit does not backfill cost reports.')
      }
      stillAuthorized()
      if (decision === 'ask') {
        if (!await confirm({ ...identity, action, team, ticket: before.identifier, includesEstimate: report }, signal)) {
          throw new Error('The user declined or dismissed Orbit’s tracker approval.')
        }
        stillAuthorized()
        const current = await linear.read(issueId, signal)
        checkIssue(current, target.team, saved.account_id, issueId)
        if (CLOSED_STATES.has(current.stateType)) throw new Error('This issue was closed while Orbit was waiting for approval. Orbit does not backfill reports.')
      }
      stillAuthorized()
      // Claim the entire completion before the first remote mutation. After an ambiguous response or a restart we prefer
      // a visible missing report over a second write. This also prevents post-revocation backfill.
      const claim = stmt(db, 'UPDATE tracker_linear_issues SET completion_claimed = 1 WHERE issue_id = ? AND completion_claimed = 0')
      if (!Number(claim.run(issueId).changes)) return 'This completion has already been claimed. Check Linear for its outcome.'
      const saveStatus = (text: string) => {
        stmt(db, 'UPDATE tracker_linear_issues SET report_status = ? WHERE issue_id = ?').run(text, issueId)
        return text
      }
      let completed: LinearIssue
      try {
        completed = await linear.complete(issueId, target.completed, signal)
        checkIssue(completed, target.team, saved.account_id, issueId)
        if (completed.state !== target.completed || completed.stateType !== 'completed') throw new Error('Linear did not confirm the configured completed state.')
        const updated: SessionRef[] = []
        recordTickets(db, run.provider, nativeRef, { created: [], seen: [ticketFact(completed)] }, Date.now(), updated)
        if (updated.length) changed?.(updated)
      } catch (err) {
        return saveStatus(`Completion of ${before.identifier} was not confirmed. ${errorMessage(err)} Check Linear before taking any further action.`)
      }
      const closed = `Completed ${completed.identifier} in Linear.`
      if (!report) return saveStatus(`${closed} Cost sharing was not continuously authorized for this ticket from creation through completion.`)
      try {
        stillAuthorized()
        await verifyIdentity()
        const includeSides = initial.rules.sides === 'allow'
        const approvedSides = new Map<string, { ref: SessionRef; revision: string }>()
        const sidePermission = (ref: SessionRef): string | null => {
          const sideRun = newestRunOf(db, ref.provider, ref.nativeRef)
          const sideFolder = sideRun?.folder ??
            stmt(db, 'SELECT folder FROM external_sessions WHERE provider = ? AND native_ref = ?').get(ref.provider, ref.nativeRef)?.folder
          if (!isCliProvider(ref.provider) || sideFolder !== run.folder) return null
          const side = effectiveTrackerPolicy(db, run.folder, { provider: ref.provider, nativeRef: ref.nativeRef }, sideRun?.id)
          return side.destination && !side.refused && side.rules.cost === 'allow' && side.rules.sides === 'allow' ? side.revision : null
        }
        stillAuthorized()
        const estimate = await sessionCostSnapshot(db, { ...run, nativeRef }, readUsage, {
          limit: 32,
          include: includeSides ? (ref) => {
            const revision = sidePermission(ref)
            if (revision === null) return false
            const key = sessionRefKey(ref.provider, ref.nativeRef)
            const approved = approvedSides.get(key)
            if (approved) return approved.revision === revision
            approvedSides.set(key, { ref, revision })
            return true
          } : undefined,
        })
        stillAuthorized()
        // Read the remote destination after the local usage pass, immediately before sending any cost.
        const destination = await linear.read(issueId, signal)
        checkIssue(destination, target.team, saved.account_id, issueId)
        if (destination.state !== target.completed || destination.stateType !== 'completed') throw new Error('The issue is no longer in the confirmed completed state.')
        stillAuthorized()
        if ([...approvedSides.values()].some(({ ref, revision }) => sidePermission(ref) !== revision)) {
          throw new Error('Side session sharing permission changed before the write.')
        }
        await linear.comment(issueId, ticketEstimate(estimate.cost, estimate.sideCosts), signal)
      } catch (err) {
        return saveStatus(`${closed} Cost report was not confirmed. ${errorMessage(err)} Orbit will not retry this report.`)
      }
      return saveStatus(`${closed} Orbit posted the API list-price estimate.`)
    })
  }

  return { connect, disconnect, status, completedStates, write }
}
