import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { isRecord } from '../../shared/guards'
import type { Scope } from '../../shared/plugins/projects'
import type { PluginAccess } from '../../shared/plugins/install'
import { HOME_LABEL_LIFETIME_MS, type HomeDestination, type ReferenceTarget, type VerifiedReference } from '../../shared/plugins/projects'
import type { SessionRef } from '../../shared/thread'
import { httpUrl } from '../../shared/urls'
import type { Identity } from './cards'

type Observation = ReferenceTarget & Pick<VerifiedReference, 'statusType'>
// A read that no longer supplies a destination invalidates the earlier evidence for that ID.
type ReadResult = Observation | { id: string }
/** Implemented by the host alongside an approved connector. Neither method runs guest code. */
export interface ReferenceAdapter {
  fromRead?(result: unknown, account: Identity): ReadResult[]
  resolve(scope: Scope, id: string, signal: AbortSignal): Promise<Observation | undefined>
}

function plain(value: unknown, limit: number): value is string {
  return typeof value === 'string' && !!value && value.length <= limit && value === value.trim() &&
    !/[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)
}

function matches(row: Observation, other: ReferenceTarget) {
  return row.id === other.id && row.key === other.key && row.url === other.url && row.status === other.status
}

function denied(): never { throw new Error('denied') }

/** Evidence belongs to one activation. A key, URL and status must come from the same host result. */
export function referenceEvidence() {
  const latest = new Map<string, { url?: string; sequence: number }>()
  const destinations = new Map<string, Observation>()
  function remember(rows: ReadResult[], sequence: number) {
    for (const row of rows) {
      const prior = latest.get(row.id)
      if (prior && prior.sequence > sequence) continue
      if (prior?.url && destinations.get(prior.url)?.id === row.id) destinations.delete(prior.url)
      if ('url' in row) destinations.set(row.url, row)
      latest.set(row.id, { url: 'url' in row ? row.url : undefined, sequence })
    }
  }
  function verify(input: unknown): VerifiedReference {
    if (!isRecord(input) || typeof input.url !== 'string' ||
        Object.keys(input).some(key => !['id', 'key', 'url', 'status', 'collapseLeadingKey'].includes(key)) ||
        (input.collapseLeadingKey !== undefined && typeof input.collapseLeadingKey !== 'boolean')) denied()
    const row = destinations.get(input.url)
    if (!row || (input.id !== undefined && input.id !== row.id)) denied()
    const url = httpUrl(row.url)
    if (!plain(row.key, 80) || !plain(row.id, 256) || !plain(row.url, 4096) ||
        url?.protocol !== 'https:' || url.username || url.password ||
        (row.status !== undefined && !plain(row.status, 160)) ||
        input.key !== row.key ||
        (input.status !== undefined && input.status !== row.status)) denied()
    const { id, key, status, statusType } = row
    return { id, key, url: row.url, status, statusType, collapseLeadingKey: input.collapseLeadingKey === true, token: randomUUID() }
  }
  function label(input: Record<string, unknown>, cardKey: string): HomeDestination {
    if (!plain(input.text, 80) || Object.keys(input).some(key => !['text', 'ref', 'reference'].includes(key))) denied()
    if (input.reference === undefined) return { cardKey, text: input.text }
    const reference = verify(input.reference)
    // Plain text is the fallback. Only the connector supplies a clickable label.
    return { cardKey, text: reference.key, reference }
  }
  return { remember, verify, label, has: (url: string) => destinations.has(url) }
}

type Issued = { reference: VerifiedReference; cardKey: string; session: SessionRef; expiresAt: number }
type Publication = PluginAccess & {
  scope: Scope
  issued: Map<string, Issued>
  controller: AbortController
  current(): boolean
}

/** A guest can close when returning Home. Only its last publication survives, never its read channel. */
export function homePublications(adapter: ReferenceAdapter | undefined, exists: (session: SessionRef, cardKey: string) => boolean,
  clear: (owner: WebContents, access: PluginAccess) => void) {
  const windows = new Map<WebContents, Publication>()
  let generation = 0
  function drop(owner: WebContents) {
    const prior = windows.get(owner)
    if (!prior) return
    windows.delete(owner)
    prior.controller.abort()
    if (prior.current()) clear(owner, { source: prior.source, approvalRevision: prior.approvalRevision })
  }
  function revoke() {
    generation++
    for (const owner of windows.keys()) drop(owner)
  }
  function activate(owner: WebContents, current: () => boolean) {
    let publication: Publication | undefined
    const activation = generation
    const check = () => {
      if (activation !== generation || !current() || (publication && windows.get(owner) !== publication)) denied()
    }
    function connect(access: PluginAccess, scope: Scope, partial: boolean) {
      check()
      for (const [window, prior] of windows) {
        if (prior.approvalRevision !== access.approvalRevision || prior.scope.workspaceId !== scope.workspaceId ||
            prior.scope.userId !== scope.userId || !prior.current()) drop(window)
      }
      const previous = windows.get(owner)
      if (partial) previous?.controller.abort()
      else drop(owner)
      publication = { ...access, scope, current, issued: partial && previous ? previous.issued : new Map(), controller: new AbortController() }
      windows.set(owner, publication)
    }
    function publish(labels: HomeDestination[], sessions: Map<string, SessionRef>, partial?: string) {
      check()
      if (!publication) denied()
      const { issued } = publication
      const now = Date.now()
      for (const [token, value] of issued) {
        if (!partial || value.cardKey === partial || value.expiresAt <= now) issued.delete(token)
      }
      for (const label of labels) {
        const { reference, cardKey } = label
        label.expiresAt = now + HOME_LABEL_LIFETIME_MS
        if (!reference) continue
        const session = sessions.get(cardKey)
        if (!session || !adapter) denied()
        issued.set(reference.token, { reference, cardKey, session, expiresAt: label.expiresAt })
      }
    }
    return { adapter, check, connect, publish, revoke: () => {
      if (activation === generation && (!publication || windows.get(owner) === publication)) revoke()
    } }
  }
  async function open(owner: WebContents, revision: string, cardKey: string, token: string, checkAccess: () => void,
    launch: (url: string) => Promise<void>) {
    const publication = windows.get(owner)
    const issued = publication?.issued.get(token)
    if (!adapter || !publication || !issued || publication.approvalRevision !== revision || issued.cardKey !== cardKey) denied()
    const { reference, session, expiresAt } = issued
    const check = () => {
      checkAccess()
      if (!publication.current() || windows.get(owner) !== publication || publication.issued.get(token) !== issued ||
          Date.now() >= expiresAt || !exists(session, cardKey)) denied()
    }
    check()
    const row = await adapter.resolve(publication.scope, reference.id, publication.controller.signal)
    check()
    if (!row || !matches(row, reference)) denied()
    await launch(reference.url)
  }
  return { activate, open, revoke, drop }
}

export type HomePublisher = ReturnType<ReturnType<typeof homePublications>['activate']>
