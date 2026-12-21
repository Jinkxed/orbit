import { isProvider, type Provider } from './types'

/** The scheme Orbit registers: `orbit://session/<provider>/<nativeRef>` opens that session's thread. */
export const ORBIT_SCHEME = 'orbit'

/** A provider session id as Orbit accepts one from outside (a forwarded request, an orbit:// link). */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/

/** The orbit:// link that opens a provider session in Orbit (parseOrbitUrl reads it back). */
export const sessionLink = (provider: Provider, nativeRef: string): string => `${ORBIT_SCHEME}://session/${provider}/${nativeRef}`

/** The orbit:// link of a session or run, from its provider and native ref; null while it has no provider session. */
export const runLink = (s: { provider: Provider; nativeRef: string | null }): string | null => (s.nativeRef ? sessionLink(s.provider, s.nativeRef) : null)

const ORBIT_PREFIX = new RegExp(`^\\s*${ORBIT_SCHEME}:`, 'i')

/** What an orbit:// link names: a provider session by its native ref. */
export interface OrbitLink {
  provider: Provider
  ref: string
}

/**
 * The session an `orbit://session/<provider>/<nativeRef>` URL names; null for anything else (another scheme or host, an
 * unknown provider, a ref that is not a plain session id, a missing or extra path segment, a query or hash). Main opens
 * what it names and an agent's message shows it as a link to that session, from this one rule.
 */
export function parseOrbitUrl(url: string): OrbitLink | null {
  // Most text it is asked about is no orbit:// URL: say so before a URL parse that would throw.
  if (!ORBIT_PREFIX.test(url)) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== `${ORBIT_SCHEME}:` || u.host !== 'session' || u.username || u.password || u.search || u.hash) return null
  const parts = u.pathname.split('/')
  if (parts.length !== 3) return null
  const [, provider, ref] = parts
  if (!isProvider(provider) || !ref || !SESSION_ID.test(ref)) return null
  return { provider, ref }
}

/** The orbit:// session links written anywhere in `text`, each as parseOrbitUrl reads it. */
export function sessionLinksIn(text: string): OrbitLink[] {
  return [...text.matchAll(/orbit:\/\/session\/\w+\/[\w-]+/gi)].flatMap(([match]) => parseOrbitUrl(match) ?? [])
}
