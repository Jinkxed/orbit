/**
 * The ChatGPT sign-in the dot's calls carry: Codex's own, read over Orbit's Codex app-server connection (`getAuthStatus`
 * with `includeToken`). Orbit never reads Codex's auth file, never stores the token and never logs it: it lives in memory
 * until five minutes before it expires, and a call ChatGPT refuses (401) asks Codex for a fresh one, once.
 */
import { inspect } from 'node:util'
import { isRecord } from '../../../shared/guards'
import type { CodexCaller } from '../codex/pages'
import type { GetAuthStatusParams } from '../codex/protocol/GetAuthStatusParams'
import { DotError } from './types'

/** What a sign-in failure names as its endpoint. */
const SIGN_IN = 'Codex sign-in'

/** A token is fetched again this long before it expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000

/** The claim ChatGPT puts its routing ids under, in the token's JWT payload. */
const AUTH_CLAIM = 'https://api.openai.com/auth'

/** Who the token is for, from its claims. */
export interface DotIdentity {
  /** `chatgpt_account_id`: sent as ChatGPT-Account-Id and X-OpenAI-Expected-Account-Id. */
  accountId: string
  /**
   * The person signed in (`chatgpt_user_id`, else `chatgpt_account_user_id`): a workspace account has many, each with a
   * dot of their own. Absent when the token names neither.
   */
  userId?: string
  /** When the token expires (ms since the epoch). */
  expiresAt: number
}

/** Who a dot's connection is for: the account and the person, whatever token they hold now. */
export type DotAccount = Pick<DotIdentity, 'accountId' | 'userId'>

/** Whether two identities are the same account and person. */
export const sameIdentity = (a: DotAccount, b: DotAccount): boolean => a.accountId === b.accountId && a.userId === b.userId

/**
 * A call made for one account met a token for another (Codex was signed in to someone else meanwhile): it was not sent,
 * nor replayed as them. The dot is looked up again for whoever is signed in now.
 */
export class DotAccountChangedError extends DotError {
  constructor(endpoint: string) {
    super(endpoint, 'Codex is now signed in to another ChatGPT account than the one this dot was found for, so nothing was sent')
    this.name = 'DotAccountChangedError'
  }
}

/** A bearer token that never prints: JSON, String() and console all show it redacted. */
export class DotToken {
  readonly #value: string

  constructor(value: string) {
    this.#value = value
  }

  /** The Authorization header's value. */
  authorization(): string {
    return `Bearer ${this.#value}`
  }

  toString(): string {
    return 'DotToken(<redacted>)'
  }

  toJSON(): string {
    return this.toString()
  }

  [inspect.custom](): string {
    return this.toString()
  }
}

/** A token and who it is for. */
export interface DotCredentials {
  token: DotToken
  identity: DotIdentity
}

/** Where the client gets its credentials. */
export interface DotTokens {
  /**
   * The kept token, or a new one when `force` (after a 401). `stale` is the token ChatGPT refused: a new one is asked for
   * only while it is still the kept one, so calls refused together, or after a refresh, share one fresh token.
   */
  get(force?: boolean, stale?: DotToken): Promise<DotCredentials>
  /**
   * Who Codex is signed in as now, read past any kept token (the sign-in may have changed since); rejects as get does,
   * NotSignedInError when it is signed in to no ChatGPT account.
   */
  current(): Promise<DotIdentity>
}

/** The claims of a ChatGPT token (its JWT payload, unverified: ChatGPT checks the signature, Orbit only routes). */
export function identityFromToken(token: string): DotIdentity {
  const fail = (what: string): never => {
    throw new DotError(SIGN_IN, `the ChatGPT token ${what}`)
  }
  const payload = token.split('.')[1]
  if (!payload) return fail('is not a JWT')
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return fail('payload is not JSON')
  }
  if (!isRecord(claims)) return fail('payload is not an object')
  const auth = claims[AUTH_CLAIM]
  if (!isRecord(auth)) return fail(`has no "${AUTH_CLAIM}" claim`)
  const accountId = auth['chatgpt_account_id']
  if (typeof accountId !== 'string' || !accountId) return fail('has no chatgpt_account_id claim')
  const exp = claims['exp']
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return fail('has no exp claim')
  const user = [auth['chatgpt_user_id'], auth['chatgpt_account_user_id']].find((v): v is string => typeof v === 'string' && v !== '')
  return { accountId, ...(user ? { userId: user } : {}), expiresAt: exp * 1000 }
}

/** Codex is not signed in to a ChatGPT account (signed out, or signed in with an API key): no dot can be reached. */
export class NotSignedInError extends DotError {
  constructor(reason: string) {
    super(SIGN_IN, reason)
    this.name = 'NotSignedInError'
  }
}

/** The token in a `getAuthStatus` answer; throws a sentence when Codex is not signed in to a ChatGPT account. */
export function tokenFromAuthStatus(result: unknown): string {
  const method = isRecord(result) ? result['authMethod'] : undefined
  if (method == null) throw new NotSignedInError('Codex is not signed in')
  if (method !== 'chatgpt' && method !== 'chatgptAuthTokens') {
    throw new NotSignedInError(`Codex is signed in with ${String(method)}, not a ChatGPT account`)
  }
  const token = isRecord(result) ? result['authToken'] : undefined
  if (typeof token !== 'string' || !token) throw new DotError(SIGN_IN, 'Codex gave no ChatGPT token')
  return token
}

/**
 * Asks Codex for its sign-in over Orbit's app-server connection (`codex`), `refresh` making it mint a new token. Rejects
 * as the call does when the connection cannot be made.
 */
export function codexAuthStatus(codex: CodexCaller, refresh: boolean): Promise<unknown> {
  return codex.call('getAuthStatus', { includeToken: true, refreshToken: refresh } satisfies GetAuthStatusParams)
}

/**
 * The dot's credentials, from `read` (codexAuthStatus in the app): kept until REFRESH_MARGIN_MS before the token
 * expires, then read again with a refresh; `get(true)` reads a new one unless the refused token was replaced already.
 * Calls made while a read of Codex is under way share it, current() included. This is the one place that notices
 * Codex signed in to another account or person: every read that finds someone else than the last read found calls
 * `onAccountChange` (the dot is looked up again for them), current() and get() alike. The token is kept from then on,
 * and the one get() that met it fails, since it was made for the account before.
 */
export class DotTokenSource implements DotTokens {
  private cached: DotCredentials | null = null
  /** Who the last read of Codex found; null before any. */
  private seen: DotAccount | null = null
  /** The read of Codex under way, which every caller shares that asks no more of it (a refresh answers a plain read too). */
  private reading: { refresh: boolean; read: Promise<{ next: DotCredentials; swapped: boolean }> } | null = null
  /** The get() under way (its read, and a refresh when that token is about to expire), which every get() shares. */
  private fetching: Promise<DotCredentials> | null = null

  constructor(
    private readonly read: (refresh: boolean) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly onAccountChange?: () => void,
  ) {}

  async current(): Promise<DotIdentity> {
    return (await this.take(false)).next.identity
  }

  get(force = false, stale?: DotToken): Promise<DotCredentials> {
    const kept = this.cached && this.fresh(this.cached) ? this.cached : null
    // Refused, but the kept token is another already: a refresh since replaced the one refused.
    if (kept && (!force || (stale !== undefined && kept.token !== stale))) return Promise.resolve(kept)
    if (this.fetching) return this.fetching
    const fetching = this.fetch(force).finally(() => {
      if (this.fetching === fetching) this.fetching = null
    })
    this.fetching = fetching
    return fetching
  }

  private fresh(c: DotCredentials): boolean {
    return c.identity.expiresAt - this.now() > REFRESH_MARGIN_MS
  }

  private async fetch(force: boolean): Promise<DotCredentials> {
    // A first read takes Codex's current token; a forced one, or one replacing a token about to expire, asks for a new.
    const refresh = force || this.cached !== null
    let read = await this.take(refresh)
    if (!refresh && !this.fresh(read.next)) read = await this.take(true)
    if (!this.fresh(read.next)) throw new DotError(SIGN_IN, 'Codex gave a ChatGPT token that is about to expire')
    if (read.swapped) throw new DotError(SIGN_IN, 'Codex is now signed in to a different ChatGPT account')
    return read.next
  }

  /**
   * One read of Codex (a refresh when `refresh`), shared while it is under way by every caller it answers (a plain read
   * never answers one that must mint a new token, which reads on its own): kept when it is fresh
   * (and, unless a refresh, newer than what is kept), and said (`onAccountChange`) when it is for someone else than the
   * last read found, which drops a kept token of theirs.
   */
  private take(refresh: boolean): Promise<{ next: DotCredentials; swapped: boolean }> {
    if (this.reading && (this.reading.refresh || !refresh)) return this.reading.read
    const read = (async () => {
      const next = this.credentials(await this.read(refresh))
      const swapped = this.seen !== null && !sameIdentity(this.seen, next.identity)
      this.seen = { accountId: next.identity.accountId, ...(next.identity.userId !== undefined ? { userId: next.identity.userId } : {}) }
      const kept = this.cached
      if (this.fresh(next) && (swapped || refresh || !kept || next.identity.expiresAt > kept.identity.expiresAt)) this.cached = next
      // Someone else signed in: what was kept is theirs no longer.
      else if (kept && !sameIdentity(kept.identity, next.identity)) this.cached = null
      if (swapped) this.onAccountChange?.()
      return { next, swapped }
    })().finally(() => {
      if (this.reading?.read === read) this.reading = null
    })
    this.reading = { refresh, read }
    return read
  }

  private credentials(status: unknown): DotCredentials {
    const raw = tokenFromAuthStatus(status)
    return { token: new DotToken(raw), identity: identityFromToken(raw) }
  }
}
