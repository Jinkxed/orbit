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
