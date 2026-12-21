import { createHash, randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { isRecord, isUuid } from '../../shared/guards'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import type { Identity } from './cards'
import { afterCommit } from '../store/db'
import { serialByKey } from '../serial'
import { createConnector } from './connector'
import type { ProjectHost } from './projects'
import { requireApproval } from './repositoryTrust'

type Read = { entity?: string; request: unknown; digest: string; cursor?: string }
function fingerprint(profile: ConnectorProfile, request: unknown, row: unknown) {
  // Only host-issued page tokens change on replay. A non-paged field named cursor is ordinary data.
  const paged = isRecord(request) && profile.operations.some(op => op.name === request.operation && op.rows)
  const cursor = paged && isRecord(row) && typeof row.cursor === 'string' ? row.cursor : undefined
  const data = cursor && isRecord(row) ? { ...row, cursor: true } : row
  return { cursor, digest: createHash('sha256').update(JSON.stringify(data)).digest('hex') }
}

const pending = new WeakMap<WebContents, ReturnType<typeof prepare>>()
const expired = () => new Error('Plugin data or access changed. Reopen the plugin to review a new draft.')

function prepare(owner: WebContents, current: () => boolean, host: ProjectHost, profile: ConnectorProfile,
  source: string, revision: string, account: Identity, reads: Read[], input: Record<string, unknown>) {
  const { title, context } = input
  if (typeof title !== 'string' || !title.trim() || title.length > 512 ||
      typeof context !== 'string' || !context.trim() || context.length > 32000 ||
      !((isUuid(input.primary) && input.directProjectId === null) ||
        (input.primary === null && isUuid(input.directProjectId)))) throw new Error('denied')
  const primary = input.primary?.toLowerCase() ?? null
  const directProjectId = input.directProjectId?.toLowerCase() ?? null
  if (!reads.some(read => read.entity === (primary ?? directProjectId))) throw new Error('denied')
  const target = createHash('sha256').update(JSON.stringify([account, primary, directProjectId])).digest('hex')
  const id = randomUUID()
  const until = Date.now() + 5 * 60_000
  const check = () => {
    if (!current() || Date.now() >= until || requireApproval(host.db, source) !== revision) throw expired()
  }
  async function verify() {
    check()
    const stop = new AbortController()
    try {
      const channel = (host.connector ?? createConnector)(host.binary, AbortSignal.any([stop.signal, AbortSignal.timeout(90_000)]), profile, check)
      const actual = await channel.connect()
      if (actual.userId !== account.userId || actual.workspaceId !== account.workspaceId ||
          actual.workspaceSlug !== account.workspaceSlug) throw expired()
      const cursors = new Map<string,string>()
      for (const read of reads) {
        let request = read.request
        if (isRecord(request) && isRecord(request.args) && typeof request.args.cursor === 'string') {
          request = { ...request, args: { ...request.args, cursor: cursors.get(request.args.cursor) } }
        }
        const result = fingerprint(profile, request, await channel.read(request))
        if (result.digest !== read.digest) throw expired()
        if (read.cursor && result.cursor) cursors.set(read.cursor, result.cursor)
      }
      check()
      if (pending.get(owner)?.id !== id) throw expired()
    } finally { stop.abort() }
  }
  function record(run: { id: string }) {
    // Claim inside the run transaction. A failed preflight can retry, but only one start can commit.
    check()
    if (pending.get(owner)?.id !== id) throw expired()
    host.db.prepare('INSERT INTO plugin_launches(plugin_id,source,run_id,workspace,account,item,project,started_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(source, source, run.id, account.workspaceId, account.userId, primary, directProjectId, Date.now())
    afterCommit(host.db, () => { if (pending.get(owner)?.id === id) pending.delete(owner) })
  }
  return { id, target, title, context, verify, record, check }
}

// A trusted click starts collection. Only Orbit's renderer can redeem the resulting draft.
export function draftBuilder(owner: WebContents, current: () => boolean, host: ProjectHost,
  profile: ConnectorProfile, source: string, revision: string, account: Identity) {
  const inOrder = serialByKey<object>()
  let collection: { read(input: unknown): Promise<unknown>; trace: Read[]; deadline: number } | undefined
  return {
    begin(read: (input: unknown) => Promise<unknown>) {
      collection = { read, trace: [], deadline: Date.now() + 90_000 }
    },
    async read(request: unknown) {
      const active = collection
      if (!active) throw expired()
      // Send replays sequentially. Validate selectors, read and record in that same order.
      return inOrder(active, async () => {
        if (collection !== active || active.trace.length >= 256 || Date.now() >= active.deadline) throw expired()
        const result = await active.read(request)
        if (collection !== active || Date.now() >= active.deadline) throw expired()
        const entity = isRecord(result) && isUuid(result.uuid) ? result.uuid.toLowerCase() : undefined
        active.trace.push({ request, entity, ...fingerprint(profile, request, result) })
        return result
      })
    },
    finish(input: Record<string, unknown>) {
      if (!collection || Date.now() >= collection.deadline) throw expired()
      const draft = prepare(owner, current, host, profile, source, revision, account, collection.trace, input)
      collection = undefined
      pending.set(owner, draft)
      return { id: draft.id, target: draft.target, title: draft.title, context: draft.context }
    },
  }
}

export async function redeemDraft(owner: WebContents, id: unknown) {
  const draft = pending.get(owner)
  if (!draft || draft.id !== id) throw expired()
  try { await draft.verify() } catch { throw expired() }
  if (pending.get(owner) !== draft) throw expired()
  return draft
}
