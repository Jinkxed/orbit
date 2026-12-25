import type { DatabaseSync } from 'node:sqlite'
import { stmt } from '../store/db'
import { shell } from 'electron'
import { isRecord } from '../../shared/guards'
import { MAX_CARD_ORDER_EDITS } from '../../shared/plugins/cardOrder'
import type { HomeDestination, ProjectNotice, Scope } from '../../shared/plugins/projects'
import type { SessionRef } from '../../shared/thread'
import type { OutsideRow } from '../../shared/types'
import type { Identity } from './cards'
import { cardProjection } from './cardProjection'
import { cardPatch, cardUpdates, reconciledOrder, type CardRowIds } from './cardUpdates'
import { ContextReadError, type Connector, type createConnector } from './connector'
import { referenceEvidence, type HomePublisher, type ReferenceAdapter } from './homeReferences'
import { draftBuilder } from './drafts'
import type { WebContents } from 'electron'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import { projectRecords } from './records'
import { discover, savedConnectionRevision, type Binding, type ProviderAccess } from './connections'
import { requireApproval } from './repositoryTrust'
import type { ViewCache, ViewCacheScope } from './viewCache'

type Binary = () => Promise<string | null>

export type ProjectHost = {
  db: DatabaseSync
  rows(): OutsideRow[]
  changedRows?(ids: CardRowIds): OutsideRow[]
  onChange?: Parameters<typeof cardUpdates>[0]
  binary: Binary
  connector?: typeof createConnector
  references?: ReferenceAdapter
  claude?: typeof createConnector
  viewClaude?(visible: (resolve: Binary) => Binary): typeof createConnector
}

export type ProjectNavigation = Map<string, Scope & { approvalRevision: string; key: string }>

export function projectActivation(host: ProjectHost, source: string, action: SessionRef | null,
  notify: (notice: ProjectNotice) => void, navigation: ProjectNavigation, home: HomePublisher,
  profile: ConnectorProfile, owner: WebContents, current: () => boolean, providers: ProviderAccess, viewCache: ViewCache, waitForCards?: (signal: AbortSignal) => Promise<void> | undefined) {
  const { db } = host
  const approvalRevision = requireApproval(db, source)
  const controller = new AbortController()
  const { signal } = controller
  let binding: Binding | undefined
  let connector: Connector
  let readSequence = 0
  let publicationSequence = 0
  let contextSequence = 0
  let connecting = false
  let revision = 0
  let updates: ReturnType<typeof cardUpdates> | undefined
  let lastCheck = 0
  let busy = 0
  let delivering = false
  let state: ReturnType<typeof begin>['activation'] | undefined
  let cacheScope: ViewCacheScope | undefined
  let connectionRevision: string | undefined
  function checkApproval() {
    if (!current()) throw new Error('denied')
    let revision: string
    try { revision = requireApproval(db, source) } catch (error) {
      viewCache.clear(source)
      throw error
    }
    if (revision !== approvalRevision) throw new Error('denied')
  }
  function check() {
    if (signal.aborted) throw new Error('denied')
    checkApproval()
    binding?.check()
    home.check()
  }
  // Scope discovery to the visible guest. Reference checks and draft replay
  // keep their original host and saved route, independent of the tab's layout.
  function discoverInView(changing: boolean) {
    if (!waitForCards) return discover(host, providers, source, profile, signal, check, changing)
    const prior = savedConnectionRevision(db, source)
    const visible = async () => {
      for (let wait = waitForCards(signal); wait; wait = waitForCards(signal)) await wait
      check()
      if (savedConnectionRevision(db, source) !== prior) throw new Error('denied')
    }
    const visibleBinary = (resolve: Binary): Binary => async () => {
      await visible()
      const result = await resolve()
      await visible()
      return result
    }
    const scoped = { ...host, binary: visibleBinary(host.binary), claude: host.viewClaude?.(visibleBinary) ?? host.claude }
    return discover(scoped, {
      ...providers,
      async choose(choices) {
        await visible()
        return providers.choose(choices)
      },
    }, source, profile, signal, check, changing)
  }
  function prepareCards(activation?: typeof state, verify = false) {
    let wait = waitForCards?.(signal)
    if (!wait && !verify) return
    const validate = () => {
      check()
      if (activation && activation !== state) throw new Error('missing')
    }
    return (async () => {
      // An account can change while hidden without changing the saved binding.
      do {
        while (wait) {
          await wait
          wait = waitForCards?.(signal)
        }
        validate()
        await connector.verify()
        validate()
        lastCheck = Date.now()
        wait = waitForCards?.(signal)
      } while (wait)
    })()
  }
  function begin(identity: Identity) {
    const records = projectRecords(db, source, identity)
    const drafts = draftBuilder(owner, current, host, profile, source, approvalRevision, identity)
    const projection = cardProjection(source, identity)
    const actionProjection = cardProjection(source, identity)
    // A receipt is written in the same transaction as its run. Reuse it only while
    // the row reader retains that exact row. Batch new and replaced rows together.
    type Receipt = { primary: string | null; directProjectId: string | null; order: number }
    const receipts = new WeakMap<OutsideRow, Receipt | null>()
    const scope = [source, identity.workspaceId, identity.userId] as const
    let visibility: { versions: string; erased: boolean; blocked: Set<string> } | undefined
    type Family = ReturnType<typeof projection.read>['snapshot']['families'][number]
    const redact = (family: Family) => ({ ...family, evidence: { titleFromInstruction: true, inferenceDisabled: true } })
    const redacted = new WeakMap<Family, ReturnType<typeof redact>>()
    function getReceipts(rows: OutsideRow[]) {
      const fresh = rows.filter(row => row.kind === 'run' && !receipts.has(row))
      if (fresh.length) {
        const found = stmt(db, `SELECT run_id,item,project,started_at FROM plugin_launches
          WHERE source=? AND workspace=? AND account=? AND run_id IN (SELECT value FROM json_each(?))`)
          .all(...scope, JSON.stringify(fresh.map(row => row.id)))
        const byId = new Map(found.map(row => [row.run_id, {
          primary: row.item as string | null, directProjectId: row.project as string | null, order: Number(row.started_at),
        }]))
        for (const row of fresh) receipts.set(row, byId.get(row.id) ?? null)
      }
      const runs = new Map<string, Receipt>()
      for (const row of rows) {
        const receipt = receipts.get(row)
        if (receipt) runs.set(row.id, receipt)
      }
      return runs
    }
    function readVisibility() {
      // Read revision stamps before parsing any account's link book, even on a quiet shared reply.
      const versions = JSON.stringify(stmt(db, 'SELECT workspace,account,revision FROM plugin_records WHERE source=? ORDER BY workspace,account').all(source))
      const erased = !!stmt(db, 'SELECT 1 FROM plugin_erased WHERE source=?').get(source)
      if (visibility?.versions === versions && visibility.erased === erased) return visibility
      const blocked = records.blocked()
      if (blocked.size) for (const root of Object.keys(records.current().book.entries)) blocked.delete(root)
      return { versions, erased, blocked }
    }
    function safe(family: Family, erased: boolean) {
      if (!erased) return family
      const prior = redacted.get(family)
      if (prior) return prior
      const result = redact(family)
      redacted.set(family, result)
      return result
    }
    function snapshot(project: typeof projection, scope: ReturnType<typeof readVisibility>) {
      const rows = host.rows()
      const result = project.read(rows, getReceipts(rows), undefined, root => !scope.blocked.has(root))
      const families = result.snapshot.families.filter(family => !scope.blocked.has(family.root)).map(family => safe(family, scope.erased))
      return { get targets() { return result.targets }, snapshot: { ...result.snapshot, families } }
    }
    visibility = readVisibility()
    const cards = snapshot(projection, visibility)
    cards.snapshot.revision = ++revision
    let displayed = new Map<string, ReturnType<typeof safe>>(cards.snapshot.families.map(family => [family.root, family]))
    let offered = new Map(cards.snapshot.families.map(({ root }) => [root, cards.targets.get(root)!]))
    const currentSnapshot = () => ({ identity, revision, families: projection.roots().map(root => displayed.get(root)!) })
    function deliver(pending: CardRowIds | null | undefined, full: boolean, base?: number, compact = false) {
      const reset = base !== revision
      const nextVisibility = readVisibility()
      const scopeChanged = visibility !== nextVisibility
      const keyed = !full && !scopeChanged && pending && host.changedRows
        ? projection.patch(pending, host.changedRows(pending), getReceipts) : undefined
      let patch
      if (keyed) {
        const changed: ReturnType<typeof safe>[] = []
        const remove: string[] = []
        for (const { family: { root } } of keyed.removed) {
          if (displayed.delete(root)) remove.push(root)
          offered.delete(root)
        }
        for (const { prior, after, targets } of keyed.upsert) {
          const root = after.family.root
          if (nextVisibility.blocked.has(root)) continue
          offered.set(root, targets.get(root)!)
          if (prior?.family === after.family) continue
          const family = safe(after.family, nextVisibility.erased)
          displayed.set(root, family)
          changed.push(family)
        }
        const place = projection.moves(keyed.placed)
        const edits = remove.length + place.length
        if (changed.length || edits) revision++
        patch = { changed, ...(edits && !reset && (compact && edits <= MAX_CARD_ORDER_EDITS
          ? { orderEdit: { baseRevision: base, remove, place } } : { order: projection.roots() })) }
      } else if (full || pending !== undefined || scopeChanged) {
        const prior = currentSnapshot()
        const current = snapshot(projection, nextVisibility)
        const delta = cardPatch(prior, current.snapshot)
        if (delta.changed.length || delta.order) revision++
        const orderEdit = compact && !scopeChanged && base !== undefined && !reset && delta.order
          ? reconciledOrder(prior.families.map(family => family.root), delta.order, base) : undefined
        patch = orderEdit ? { changed: delta.changed, orderEdit } : delta
        displayed = new Map(current.snapshot.families.map(family => [family.root, family]))
        offered = new Map(current.snapshot.families.map(({ root }) => [root, current.targets.get(root)!]))
      } else patch = { changed: [] }
      visibility = nextVisibility
      if (base === undefined) return currentSnapshot()
      return reset ? { reset: currentSnapshot() } : { identity, revision, ...patch }
    }
    let sessionRef: string | undefined
    if (action) {
      sessionRef = Array.from(cards.targets.values()).find(t =>
        t.session.id === action.id && t.session.type === action.type)?.root
      if (!sessionRef || !cards.snapshot.families.some(f => f.root === sessionRef)) throw new Error('denied')
    }
    const shared = () => !!stmt(db, 'SELECT 1 FROM plugin_records WHERE source=? AND (workspace<>? OR account<>?) LIMIT 1').get(...scope)
    return { sessions: cards.snapshot, activation: {
      shared, identity, drafts, evidence: referenceEvidence(), records, sessionRef, deliver,
      currentCards: () => snapshot(actionProjection, readVisibility()), offeredTargets: () => new Map(offered),
      deadline: () => projection.rewound() ? 0 : projection.deadline(),
    } }
  }

  async function invoke(method: string, input: unknown) {
    if (method === 'changeConnection' && binding && state && !action && !connecting) {
      connecting = true
      try {
        const next = await discoverInView(true)
        if (!next) return 'unchanged'
        // Invalidate pending reads before requesting a new sandbox. No connection state crosses views.
        viewCache.clear(source, { approvalRevision, connectionRevision })
        navigation.delete(source)
        home.revoke()
        controller.abort()
        providers.reload(approvalRevision)
        return 'changed'
      } finally { connecting = false }
    }
    if (method === 'connect' && !connecting) {
      connecting = true
      let identity: Identity
      try {
        // Discovery itself can start a provider. Wait for the first layout,
        // then recheck the account below if discovery is covered in flight.
        for (let wait = waitForCards?.(signal); wait; wait = waitForCards?.(signal)) {
          await wait
          check()
        }
        if (!binding) {
          connectionRevision = savedConnectionRevision(db, source)
          const selected = await discoverInView(false)
          if (!selected) throw new Error('cancelled')
          binding = selected
          connector = selected.connector
          identity = selected.identity
        } else identity = await connector.connect()
        const pending = prepareCards()
        if (pending) await pending
      } finally { connecting = false }
      check()
      connectionRevision = savedConnectionRevision(db, source)
      if (connectionRevision === undefined) throw new Error('denied')
      cacheScope = { ...identity, provider: binding.provider, approvalRevision, connectionRevision }
      const cached = viewCache.connect(source, cacheScope, !action)
      if (host.onChange) {
        updates ??= cardUpdates(host.onChange, signal)
        updates.consumed()
      }
      const { sessions, activation } = begin(identity)
      state = activation
      home.connect({ source, approvalRevision }, { workspaceId: identity.workspaceId, userId: identity.userId }, !!action)
      lastCheck = Date.now()
      const prior = navigation.get(source)
      const returnKey = prior?.approvalRevision === approvalRevision &&
        prior.workspaceId === identity.workspaceId && prior.userId === identity.userId ? prior.key : undefined
      navigation.delete(source)
      return { identity, sessions, sessionRef: state.sessionRef, returnKey,
        ...state.records.current(), provider: binding.provider,
        ...(cached && { viewCache: cached }),
        capabilities: [...(updates ? ['sessions.changes'] : []), ...(home.adapter ? ['home.sessionReferences'] : []), ...(!action ? ['connections.change', 'view.cache'] : [])] }
    }
    if (method === 'cache') {
      if (action || !state || !cacheScope || connecting) return false
      return viewCache.write(source, cacheScope, input)
    }
    if (!state) throw new Error('denied')
    const activation = state
    const { records, drafts, evidence, identity, sessionRef } = activation
    const scope = { workspaceId:identity.workspaceId, userId:identity.userId }
    if (method === 'beginContext') {
      contextSequence++
      return drafts.begin(connector.contextReader())
    }
    if (method === 'read' || method === 'contextRead') {
      const sequence = ++readSequence
      const answer = await (method === 'contextRead' ? drafts.read(input) : connector.read(input))
      check()
      if (activation !== state) throw new Error('missing')
      evidence.remember(home.adapter?.fromRead?.(answer, identity) ?? [], sequence)
      lastCheck = Date.now()
      return answer
    }
    if (method === 'close' && action) return notify({source,approvalRevision,kind:'close'})
    const due = () => Math.min(lastCheck + 60_000, activation.deadline())
    if (method === 'waitCards' && updates) {
      // Even a data-free wake can reveal *when* a foreign session changed.
      // Use a fixed cadence on shared installations, including time-based transitions.
      const shared = activation.shared()
      const tick = Date.now() + 1500
      await updates.wait(shared ? tick : due(), shared)
      check()
      if (activation !== state) throw new Error('missing')
      if (!shared && activation.shared()) await updates.wait(Math.max(tick, Math.ceil(Date.now() / 1500) * 1500), true)
      if (activation !== state) throw new Error('missing')
      return true
    }
    if (method === 'snapshot' || (method === 'cardChanges' && updates)) {
      const delta = method === 'cardChanges'
      if (delta && (!isRecord(input) || !Number.isSafeInteger(input.revision) ||
        (input.orderEdits !== undefined && input.orderEdits !== true))) throw new Error('missing')
      if (delivering) throw new Error('conflict')
      delivering = true
      try {
        const previousCheck = lastCheck
        const now = Date.now()
        const pending = prepareCards(activation, now - previousCheck >= 60_000 || now < previousCheck)
        if (pending) await pending
        const clockRewound = Date.now() < previousCheck
        // On shared installations release quiet and dirty replies on the same timer.
        const release = delta && activation.shared() ? new Promise<void>(resolve => setTimeout(resolve, 100)) : undefined
        const request = delta ? input as { revision: number; orderEdits?: true } : undefined
        const reply = activation.deliver(updates?.pending(), !delta || clockRewound || Date.now() >= activation.deadline(),
          request?.revision, request?.orderEdits)
        updates?.consumed()
        if (release) {
          await release
          if (activation !== state) throw new Error('missing')
        }
        return reply
      } finally { delivering = false }
    }
    // Label refreshes race each other, but must never cancel a save. Saves have their own record revision.
    const publication = method === 'labels' ? ++publicationSequence : undefined
    const context = contextSequence
    const offered = publication === undefined ? undefined : activation.offeredTargets()
    if (method === 'open' || method === 'save' || method === 'labels') {
      await prepareCards(activation, true)
    } else {
      await connector.verify()
      lastCheck = Date.now()
    }
    check()
    if (activation !== state || (publication !== undefined && publication !== publicationSequence)) throw new Error('missing')
    const publish = (cards: ReturnType<typeof activation.currentCards>, requested: unknown[]) => {
      const { targets } = cards
      const labels: HomeDestination[] = []
      const sessions = new Map<string, SessionRef>()
      const allowed = new Set(cards.snapshot.families.map(f => f.root))
      for (const label of requested) {
        if (!isRecord(label) || typeof label.ref !== 'string') throw new Error('denied')
        const target = targets.get(label.ref)
        const prior = offered?.get(label.ref)
        if (!target || !prior || target.session.id !== prior.session.id || target.session.type !== prior.session.type ||
            !allowed.has(label.ref) || (sessionRef && sessionRef !== label.ref)) throw new Error('missing')
        sessions.set(target.cardKey, target.session)
        labels.push(evidence.label(label, target.cardKey))
      }
      const partial = sessionRef ? targets.get(sessionRef)?.cardKey : undefined
      if (sessionRef && !partial) throw new Error('missing')
      home.publish(labels, sessions, partial)
      notify({source,approvalRevision,kind:'labels',scope,workspaceSlug:identity.workspaceSlug,labels,partial})
    }
    if (!isRecord(input)) throw new Error('denied')
    switch (method) {
      case 'save': {
        const { snapshot } = activation.currentCards()
        const allowed = new Set(snapshot.families.map(f => f.root))
        const origins = new Map(snapshot.families.flatMap(f => f.origin ? [[f.root, f.origin] as const] : []))
        return records.save(input, allowed, origins)
      }
      case 'open': {
        const { targets, snapshot } = activation.currentCards()
        const target = typeof input.ref === 'string' && targets.get(input.ref)
        const family = target && snapshot.families.find(f => f.root === target.root)
        if (!target || !family) throw new Error('missing')
        if (typeof input.returnKey === 'string' && input.returnKey.length <= 256) {
          navigation.set(source, { ...scope, approvalRevision, key: input.returnKey })
        }
        const selected = target.cardKey === targets.get(family.root)?.cardKey ? targets.get(family.openTarget) : target
        if (!selected) throw new Error('missing')
        return notify({ source,approvalRevision,kind:'open',session:selected.session,retained:family.members.map(m => targets.get(m.ref)!.cardKey) })
      }
      case 'compose':
        if (context !== contextSequence) throw new Error('missing')
        return notify({source,approvalRevision,kind:'compose',...drafts.finish(input)})
      case 'external': {
        const url = input.url
        if (typeof url !== 'string' || !evidence.has(url)) throw new Error('missing')
        return shell.openExternal(url)
      }
      case 'labels': {
        const cards = activation.currentCards()
        if (!Array.isArray(input.labels) || input.labels.length > cards.targets.size * 8) throw new Error('denied')
        return publish(cards, input.labels)
      }
      default: throw new Error('denied')
    }
  }

  return {
    checkApproval,
    check,
    dispose: () => controller.abort(),
    async call(method: string, input: unknown) {
      busy++
      try {
        check()
        if (busy > 16) throw new Error('transient')
        const answer = await invoke(method,input)
        if (method !== 'changeConnection' || answer !== 'changed') check()
        return answer
      } catch (err) {
        if (err instanceof ContextReadError) throw err
        const reason = err instanceof Error ? err.message : ''
        if (!signal.aborted && (method === 'changeConnection' || (method === 'connect' && !state))) {
          if (reason === 'cancelled') throw new Error('cancelled')
          if (reason === 'unavailable') {
            if (method === 'changeConnection') return 'unavailable'
            // A later sign-in may select the same account after an unlink.
            if (current()) viewCache.clear(source, { approvalRevision, connectionRevision })
            throw new Error('unavailable')
          }
        }
        if (reason === 'denied' || reason === 'unavailable') {
          if (!signal.aborted && current()) {
            viewCache.clear(source, { approvalRevision, connectionRevision })
            // A superseded connection cannot revoke a newer view's publication.
            if (connectionRevision === undefined || connectionRevision === savedConnectionRevision(db, source)) {
              home.revoke()
              notify({source,approvalRevision,kind:'revoked'})
            }
          }
          controller.abort()
          throw new Error('denied')
        }
        throw new Error(['missing','conflict'].includes(reason) ? reason : 'transient')
      } finally { busy-- }
    },
  }
}
