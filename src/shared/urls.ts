import { parseOrbitUrl } from './orbitLinks'

/** The URL when `s` parses as an http or https URL, else null. */
export function httpUrl(s: unknown): URL | null {
  if (typeof s !== 'string') return null
  try {
    const url = new URL(s)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const C0_CONTROL = /[\u0000-\u001f]/
/** The line an agent points at in a file: `:12`, `:12:5`, `:12-20`, `:L12`. */
const LINE = 'L?\\d+(?:[-:]L?\\d+)?'
export const LINE_SUFFIX = new RegExp(`:${LINE}$`)
/** A bare file at a line (`README.md:12`): what reads as a scheme is a file's name (with its extension) and a line. */
const BARE_FILE_AT_LINE = new RegExp(`^[^:/]*\\.[^:/]+:${LINE}$`)

/**
 * What a link in an agent's message names: a web page (http, https), a session in Orbit (`orbit://session/...`), a
 * local file (`file:`, absolute or `~/`), a file relative to the message's folder, or nothing Orbit opens (another
 * scheme, an in-page anchor). The renderer decides what shows as a link and main what it opens from this one rule, so a
 * link never shows that main would refuse.
 */
export function linkKind(href: string): 'web' | 'session' | 'file' | 'relative' | null {
  const h = href.trim()
  // WHATWG URL parsing strips C0 controls (`\u0000`-`\u001f`) and treats `/` and `\` alike in authority-relative prefixes.
  if (!h || C0_CONTROL.test(h) || h.startsWith('#') || /^[\\/]{2}/.test(h)) return null
  if (httpUrl(h)) return 'web'
  if (parseOrbitUrl(h)) return 'session'
  // A file on another host (`file://server/a.md`, `file://~/a.md`) is not one Orbit can open.
  if (/^file:/i.test(h)) return localFileUrl(h) ? 'file' : null
  if (SCHEME.test(h) && !BARE_FILE_AT_LINE.test(h)) return null
  return h.startsWith('/') || h === '~' || h.startsWith('~/') ? 'file' : 'relative'
}

/** True for a `file:` URL that parses and names no host but this Mac (none, or localhost). */
function localFileUrl(s: string): boolean {
  try {
    const { host } = new URL(s)
    return !host || host === 'localhost'
  } catch {
    return false
  }
}

/** Hosts of the connector families a lookup reads; a subdomain entry also covers its subdomains. */
const EVIDENCE_HOSTS: { host: string; subdomains: boolean }[] = [
  { host: 'slack.com', subdomains: true },
  { host: 'linear.app', subdomains: false },
  { host: 'docs.google.com', subdomains: false },
  { host: 'drive.google.com', subdomains: false },
  { host: 'mail.google.com', subdomains: false },
  { host: 'calendar.google.com', subdomains: false },
  { host: 'granola.ai', subdomains: true },
]

/**
 * True for an https URL (no credentials) on a connector family's own host. Evidence links are shown to Chad and
 * opened on a click; a model steered by injected text could put data in a link to any other host.
 */
export function isEvidenceUrl(s: string): boolean {
  const url = httpUrl(s)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return EVIDENCE_HOSTS.some((h) => host === h.host || (h.subdomains && host.endsWith(`.${h.host}`)))
}
