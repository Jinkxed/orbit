import { isProvider, type Provider } from './types'

export const ORBIT_SCHEME = 'orbit'

/** Session refs and opaque local object IDs share the same bounded path alphabet. */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const validId = (id: unknown): id is string => typeof id === 'string' && SESSION_ID.test(id)

/** Session-only callers, including handoffs, need the provider and native ref. */
export interface OrbitLink {
  provider: Provider
  ref: string
}

const OBJECT_KINDS = ['task', 'site', 'agent', 'group', 'meeting', 'project', 'shift', 'reminder'] as const
type ObjectKind = (typeof OBJECT_KINDS)[number]
const isObjectKind = (kind: string): kind is ObjectKind => OBJECT_KINDS.some((value) => value === kind)

export type OrbitTarget = ({ kind: 'session' } & OrbitLink) | { kind: ObjectKind; id: string }

/** Existing session URLs stay usable in messages, notifications and saved records. */
export const sessionLink = (provider: Provider, nativeRef: string): string => `${ORBIT_SCHEME}://session/${provider}/${nativeRef}`

export const runLink = (s: { provider: Provider; nativeRef: string | null }): string | null => (s.nativeRef ? sessionLink(s.provider, s.nativeRef) : null)

export function orbitUrl(target: OrbitTarget): string | null {
  if (target.kind === 'session') return isProvider(target.provider) && validId(target.ref) ? sessionLink(target.provider, target.ref) : null
  return isObjectKind(target.kind) && validId(target.id) ? `${ORBIT_SCHEME}://${target.kind}/${target.id}` : null
}

const PREFIX = /^orbit:\/\//i

/** Read literal segments so URL normalization cannot strip controls or collapse dot segments. */
export function parseOrbitTarget(url: string): OrbitTarget | null {
  const input = url.trim()
  if (!PREFIX.test(input)) return null
  const parts = input.slice(ORBIT_SCHEME.length + 3).split('/', 4)
  const [kind, id, ref] = parts
  if (kind === 'session') {
    return parts.length === 3 && isProvider(id) && validId(ref) ? { kind, provider: id, ref } : null
  }
  return parts.length === 2 && isObjectKind(kind) && validId(id) ? { kind, id } : null
}

/** Keep the session-only boundary even as new address kinds become available. */
export function parseOrbitUrl(url: string): OrbitLink | null {
  const target = parseOrbitTarget(url)
  return target?.kind === 'session' ? { provider: target.provider, ref: target.ref } : null
}

/** A pasted session link can scope a read. Never grant it for a prefix of a longer path or query. */
export function sessionLinksIn(text: string): OrbitLink[] {
  const links = /(?<![\w:/])orbit:\/\/session\/\w+\/[\w-]+(?=$|[\s)\]}<>"*~”’»'`]|[.,;:!?](?=\s|$))/gi
  return [...text.matchAll(links)].flatMap(([match]) => parseOrbitUrl(match) ?? [])
}
