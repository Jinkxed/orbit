import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { NOT_AN_OPENROUTER_KEY, OPENROUTER_KEY_PATTERN, type OpenRouterUsage } from '../../shared/openrouter'
import { cap } from '../../shared/untrusted'

/** The longest key label kept: OpenRouter's text, untrusted. */
const LABEL_MAX = 120

/** OpenRouter's read of the key it is called with: its label, spend and limit. */
export const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key'

/** What a key OpenRouter does not accept (401, 403) hears. */
export const OPENROUTER_REFUSED = 'OpenRouter refused this key'

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** OpenRouter's answer to GET /key as OpenRouterUsage; throws when it holds no key data. */
export function parseUsage(body: unknown): OpenRouterUsage {
  const data = isRecord(body) ? body['data'] : undefined
  if (!isRecord(data)) throw new Error('OpenRouter answered without the key data')
  return {
    label: typeof data['label'] === 'string' && data['label'] ? cap(data['label'], LABEL_MAX) : null,
    total: num(data['usage']) ?? 0,
    daily: num(data['usage_daily']) ?? 0,
    weekly: num(data['usage_weekly']) ?? 0,
    monthly: num(data['usage_monthly']) ?? 0,
    limit: num(data['limit']),
    remaining: num(data['limit_remaining']),
  }
}

/**
 * The key's spend as OpenRouter reports it. Rejects with OPENROUTER_REFUSED when OpenRouter does not accept the key,
 * with the network's own message when it cannot be reached, and never with the key in the message.
 */
export async function readSpend(key: string, fetchImpl: typeof fetch = fetch): Promise<OpenRouterUsage> {
  // A shell's OPENROUTER_API_KEY is checked as a pasted one is: a malformed one (a newline in it) would otherwise fail
  // in fetch's header check, whose message quotes the whole header, key and all.
  if (!OPENROUTER_KEY_PATTERN.test(key)) throw new Error(NOT_AN_OPENROUTER_KEY)
  let res: Response
  try {
    res = await fetchImpl(OPENROUTER_KEY_URL, { headers: { Authorization: `Bearer ${key}` }, redirect: 'error' })
  } catch (err) {
    // A redirect is refused (redirect: 'error'), so the key is never sent on to another host.
    // Node's fetch says only "fetch failed"; the cause says why (no network, DNS, TLS).
    const cause = err instanceof Error && err.cause !== undefined ? errorMessage(err.cause) : null
    throw new Error(`Could not reach OpenRouter: ${cause ?? errorMessage(err)}`)
  }
  if (res.status === 401 || res.status === 403) throw new Error(OPENROUTER_REFUSED)
  if (!res.ok) throw new Error(`OpenRouter answered ${res.status} reading the key's spend`)
  let body: unknown
  try {
    body = await res.json()
  } catch {
    throw new Error('OpenRouter answered without the key data')
  }
  return parseUsage(body)
}
