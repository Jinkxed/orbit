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

// A null label reserves an address kind without offering a desktop destination.
export const objectLabels = {
  task: 'Tasks', site: 'Sites', agent: 'Agents', group: 'Groups', meeting: 'Meetings',
  project: null, shift: 'Shifts', reminder: 'Reminders',
} as const
type ObjectKind = keyof typeof objectLabels
const isObjectKind = (kind: string): kind is ObjectKind => Object.hasOwn(objectLabels, kind)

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

export function desktopTarget(url: string): OrbitTarget | null {
  const target = parseOrbitTarget(url)
  return target && (target.kind === 'session' || objectLabels[target.kind]) ? target : null
}

/** Keep the session-only boundary even as new address kinds become available. */
export function parseOrbitUrl(url: string): OrbitLink | null {
  const target = parseOrbitTarget(url)
  return target?.kind === 'session' ? { provider: target.provider, ref: target.ref } : null
}

// Both suggestions and scoped session reads require whole addresses, never prefixes of paths or queries.
export function* targetsIn(text: string) {
  for (const [match] of text.matchAll(/(?<![\w:/])orbit:\/\/[\w/-]+(?=$|[\s)\]}<>"*~”’»'`]|[.,;:!?](?=\s|$))/gi)) {
    const target = desktopTarget(match)
    if (target) yield target
  }
}

export function sessionLinksIn(text: string): OrbitLink[] {
  const sessions: OrbitLink[] = []
  for (const target of targetsIn(text)) {
    if (target.kind === 'session') sessions.push({ provider: target.provider, ref: target.ref })
  }
  return sessions
}
