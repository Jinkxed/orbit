import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ConnectorProfile } from '../../shared/plugins/connector'
import type { Identity } from './cards'
import type { Connector } from './connector'
import { codexConnector } from './codexReads'
import type { ProjectHost } from './projects'
import { ReadDenied } from './profiles'

export type Provider = 'codex' | 'claude'
export type Choice = { provider: Provider; identity: Identity }
export type ProviderAccess = {
  choose(choices: Choice[]): Promise<number | undefined>
  reload(approvalRevision: string): void
}
export type Route = { provider: Provider; check(): void }
export type Binding = Route & { connector: Connector; identity: Identity }
type Candidate = Choice & { connector: Connector; stop: AbortController }

function fingerprint(identity: Identity) {
  return createHash('sha256').update(JSON.stringify([identity.workspaceId, identity.userId, identity.workspaceSlug])).digest('hex')
}

function saved(db: DatabaseSync, source: string) {
  const row = db.prepare('SELECT provider, account_hash, revision FROM plugin_connections WHERE source=?').get(source)
  if (!row) return
  const { provider, account_hash, revision } = row
  if ((provider !== 'codex' && provider !== 'claude') || typeof account_hash !== 'string' || typeof revision !== 'string') throw new ReadDenied()
  return { provider: provider as Provider, hash: account_hash, revision }
}

export function savedConnectionRevision(db: DatabaseSync, source: string) {
  return saved(db, source)?.revision
}

function guard(db: DatabaseSync, source: string, revision: string | undefined) {
  return () => {
    if (savedConnectionRevision(db, source) !== revision) throw new ReadDenied()
  }
}

function channel(host: ProjectHost, provider: Provider, signal: AbortSignal, profile: ConnectorProfile, check: () => void) {
  const factory = provider === 'claude' ? host.claude : host.connector ?? codexConnector
  if (!factory) throw new Error('unavailable')
  return factory(host.binary, signal, profile, check)
}

// Reference clicks and Send never discover a different connection or open a chooser.
export function savedRoute(db: DatabaseSync, source: string): Route {
  const prior = saved(db, source)
  if (!prior) throw new ReadDenied()
  return { provider: prior.provider, check: guard(db, source, prior.revision) }
}

export function reopen(host: ProjectHost, profile: ConnectorProfile, signal: AbortSignal, check: () => void, route: Route) {
  route.check()
  return channel(host, route.provider, signal, profile, () => { check(); route.check() })
}

export async function discover(host: ProjectHost, access: ProviderAccess, source: string, profile: ConnectorProfile,
  signal: AbortSignal, check: () => void, changing: boolean): Promise<Binding | undefined> {
  const { db } = host
  const prior = saved(db, source)
  const stillCurrent = guard(db, source, prior?.revision)
  const candidates: Candidate[] = []
  const probes: AbortController[] = []
  let selected: Candidate | undefined
  const validate = () => { signal.throwIfAborted(); check(); stillCurrent() }

  async function probe(provider: Provider) {
    validate()
    const stop = new AbortController()
    probes.push(stop)
    try {
      const connector = channel(host, provider, AbortSignal.any([signal, stop.signal]), profile, check)
      const identity = await connector.connect()
      validate()
      const candidate = { provider, identity, connector, stop }
      candidates.push(candidate)
      return candidate
    } catch (error) {
      stop.abort()
      validate()
      if (error instanceof Error && error.message === 'unavailable') return
      throw error
    }
  }

  try {
    // Reuse the selected route on ordinary opens. An account change must be confirmed
    // even when a single provider remains. Never fail over on a refused read.
    let choice: Candidate | undefined
    if (prior && !changing) {
      const known = await probe(prior.provider)
      if (known && fingerprint(known.identity) === prior.hash) choice = known
      else await probe(prior.provider === 'codex' ? 'claude' : 'codex')
    } else {
      // A refusal must stop even a sibling that is still waiting for its provider.
      await Promise.all([probe('codex'), probe('claude')])
    }
    validate()
    if (!candidates.length) throw new Error('unavailable')
    if (!choice) {
      candidates.sort((a, b) => Number(a.provider === 'claude') - Number(b.provider === 'claude'))
      if (!prior && !changing && new Set(candidates.map(c => fingerprint(c.identity))).size === 1) {
        choice = candidates[0]
      } else {
        const index = await access.choose(candidates.map(({ provider, identity }) => ({ provider, identity })))
        validate()
        if (index === undefined) return
        choice = candidates[index]
      }
      // A fast probe can change account while the other provider or chooser is pending.
      if (!choice) throw new ReadDenied()
      await choice.connector.verify()
      validate()
    }
    const { provider, identity, connector } = choice
    const hash = fingerprint(identity)
    let revision = prior?.revision
    if (!prior || prior.provider !== provider || prior.hash !== hash) {
      revision = randomUUID()
      db.prepare(`INSERT INTO plugin_connections(source,provider,account_hash,revision) VALUES(?,?,?,?)
        ON CONFLICT(source) DO UPDATE SET provider=excluded.provider,account_hash=excluded.account_hash,revision=excluded.revision`)
        .run(source, provider, hash, revision)
    } else if (changing) return
    selected = choice
    return { provider, identity, connector, check: guard(db, source, revision) }
  } finally {
    for (const stop of probes) if (stop !== selected?.stop || changing) stop.abort()
  }
}
