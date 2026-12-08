// @vitest-environment node
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  codexAuthStatus,
  DotToken,
  DotTokenSource,
  identityFromToken,
  NotSignedInError,
  REFRESH_MARGIN_MS,
  tokenFromAuthStatus,
} from '../../../../src/main/providers/dot/auth'
import { DotError } from '../../../../src/main/providers/dot/types'
import { ACCOUNT, fakeJwt, OWNER_MEMBER } from './fakes'

describe('identityFromToken', () => {
  it('reads the account, the member id and the expiry from the claims', () => {
    expect(identityFromToken(fakeJwt({ exp: 2_000_000_000 }))).toEqual({ accountId: ACCOUNT, userId: 'user-owner-1', expiresAt: 2_000_000_000_000 })
    // No chatgpt_user_id: the account's member id stands for the user.
    expect(identityFromToken(fakeJwt({ exp: 2_000_000_000, auth: { chatgpt_account_id: ACCOUNT, chatgpt_account_user_id: OWNER_MEMBER } }))).toMatchObject({ userId: OWNER_MEMBER })
  })

  it('names what is missing', () => {
    const fails = (token: string) => {
      try {
        identityFromToken(token)
      } catch (err) {
        expect(err).toBeInstanceOf(DotError)
        return (err as Error).message
      }
      throw new Error('it did not fail')
    }
    expect(fails('opaque')).toBe('Codex sign-in: the ChatGPT token is not a JWT')
    expect(fails('a.bm90IGpzb24.c')).toBe('Codex sign-in: the ChatGPT token payload is not JSON')
    expect(fails(fakeJwt({ auth: null }))).toBe('Codex sign-in: the ChatGPT token has no "https://api.openai.com/auth" claim')
    expect(fails(fakeJwt({ auth: { chatgpt_account_user_id: OWNER_MEMBER } }))).toBe('Codex sign-in: the ChatGPT token has no chatgpt_account_id claim')
    expect(fails(fakeJwt({ exp: null }))).toBe('Codex sign-in: the ChatGPT token has no exp claim')
  })
})

describe('tokenFromAuthStatus', () => {
  it('takes a ChatGPT sign-in token, and says why there is none otherwise', () => {
    const jwt = fakeJwt()
    expect(tokenFromAuthStatus({ authMethod: 'chatgpt', authToken: jwt, requiresOpenaiAuth: true })).toBe(jwt)
    expect(() => tokenFromAuthStatus({ authMethod: null, authToken: null })).toThrow('Codex sign-in: Codex is not signed in')
    expect(() => tokenFromAuthStatus({ authMethod: 'apikey', authToken: 'sk-x' })).toThrow('Codex sign-in: Codex is signed in with apikey, not a ChatGPT account')
    expect(() => tokenFromAuthStatus({ authMethod: 'chatgpt', authToken: '' })).toThrow('Codex sign-in: Codex gave no ChatGPT token')
    expect(() => tokenFromAuthStatus('nope')).toThrow('Codex is not signed in')
    expect(() => tokenFromAuthStatus({ authMethod: null })).toThrow(NotSignedInError)
  })
})

describe('DotToken', () => {
  it('never prints its value', () => {
    const t = new DotToken('secret-value')
    expect(t.authorization()).toBe('Bearer secret-value')
    for (const shown of [String(t), JSON.stringify({ t }), inspect(t), `${t}`]) expect(shown).not.toContain('secret-value')
  })
})

describe('DotTokenSource', () => {
  const status = (exp: number, account = ACCOUNT) => ({
    authMethod: 'chatgpt',
    authToken: fakeJwt({ exp, auth: { chatgpt_account_id: account, chatgpt_account_user_id: OWNER_MEMBER } }),
  })

  it('keeps a token until five minutes before it expires, then reads a refreshed one', async () => {
    let now = 1_000_000_000_000
    const reads: boolean[] = []
    const expSec = now / 1000 + 3600
    const source = new DotTokenSource(
      async (refresh) => {
        reads.push(refresh)
        return status(refresh ? expSec + 3600 : expSec)
      },
      () => now,
    )
    const first = await source.get()
    expect(await source.get()).toBe(first)
    now = expSec * 1000 - REFRESH_MARGIN_MS - 1
    expect(await source.get()).toBe(first)
    now += 2
    const second = await source.get()
    expect(second).not.toBe(first)
    expect(second.identity.expiresAt).toBe((expSec + 3600) * 1000)
    expect(reads).toEqual([false, true])
  })

  it('reads a new token when forced, and shares one read between calls made together', async () => {
    const reads: boolean[] = []
    const source = new DotTokenSource(async (refresh) => {
      reads.push(refresh)
      return status(Date.now() / 1000 + 3600)
    })
    const [a, b] = await Promise.all([source.get(), source.get()])
    expect(a).toBe(b)
    await source.get(true)
    expect(reads).toEqual([false, true])
  })

  it("asks for a refresh when Codex's current token is about to expire", async () => {
    const reads: boolean[] = []
    const source = new DotTokenSource(async (refresh) => {
      reads.push(refresh)
      return status(Date.now() / 1000 + (refresh ? 3600 : 60))
    })
    await source.get()
    expect(reads).toEqual([false, true])
  })

  it('fails when a refreshed token is still about to expire, or is for another account', async () => {
    const stale = new DotTokenSource(async () => status(Date.now() / 1000 + 60))
    await expect(stale.get()).rejects.toThrow('Codex sign-in: Codex gave a ChatGPT token that is about to expire')
    let account = ACCOUNT
    const switched = new DotTokenSource(async () => status(Date.now() / 1000 + 3600, account))
    await switched.get()
    account = 'acct-other'
    await expect(switched.get(true)).rejects.toThrow('Codex sign-in: Codex is now signed in to a different ChatGPT account')
  })

  it('current() reads who Codex is signed in as now, past the kept token, and a different user replaces what was kept', async () => {
    let user = 'user-a'
    const reads: boolean[] = []
    const source = new DotTokenSource(async (refresh) => {
      reads.push(refresh)
      return { authMethod: 'chatgpt', authToken: fakeJwt({ auth: { chatgpt_account_id: ACCOUNT, chatgpt_user_id: user } }) }
    })
    const kept = await source.get()
    expect(await source.current()).toMatchObject({ accountId: ACCOUNT, userId: 'user-a' })
    // Read past the cache, without minting a new token.
    expect(reads).toEqual([false, false])
    expect(await source.get()).toBe(kept)
    // Same workspace account, another person signed in: what was kept goes.
    user = 'user-b'
    expect(await source.current()).toMatchObject({ userId: 'user-b' })
    expect((await source.get()).identity.userId).toBe('user-b')
  })

  it('a forced read finding another account fails that call once and keeps the new account, saying so; it does not fail for good', async () => {
    let account = ACCOUNT
    const changes: number[] = []
    const source = new DotTokenSource(async () => status(Date.now() / 1000 + 3600, account), Date.now, () => changes.push(1))
    await source.get()
    account = 'acct-other'
    await expect(source.get(true)).rejects.toThrow('Codex sign-in: Codex is now signed in to a different ChatGPT account')
    expect(changes).toHaveLength(1)
    expect((await source.get()).identity.accountId).toBe('acct-other')
    expect((await source.get(true)).identity.accountId).toBe('acct-other')
    expect(changes).toHaveLength(1)
  })

  it('current() names the account and user, rejects with NotSignedInError when signed out or on an API key, and as the read does otherwise', async () => {
    expect(await new DotTokenSource(async () => ({ authMethod: 'chatgpt', authToken: fakeJwt() })).current()).toMatchObject({ accountId: ACCOUNT, userId: 'user-owner-1' })
    await expect(new DotTokenSource(async () => ({ authMethod: null, authToken: null })).current()).rejects.toThrow(NotSignedInError)
    await expect(new DotTokenSource(async () => ({ authMethod: 'apikey', authToken: null })).current()).rejects.toThrow(NotSignedInError)
    await expect(new DotTokenSource(async () => ({ authMethod: 'chatgpt', authToken: '' })).current()).rejects.toThrow('Codex gave no ChatGPT token')
    await expect(new DotTokenSource(async () => Promise.reject(new Error('codex app-server exited 1'))).current()).rejects.toThrow('exited 1')
  })

  it('says every change of account or person, found by current() or by get(), once each', async () => {
    let user = 'user-a'
    const changes: number[] = []
    const source = new DotTokenSource(
      async () => ({ authMethod: 'chatgpt', authToken: fakeJwt({ auth: { chatgpt_account_id: ACCOUNT, chatgpt_user_id: user } }) }),
      Date.now,
      () => changes.push(1),
    )
    await source.current()
    await source.get()
    expect(changes).toHaveLength(0)
    user = 'user-b'
    await source.current()
    await source.current()
    expect(changes).toHaveLength(1)
    user = 'user-c'
    await expect(source.get(true)).rejects.toThrow('different ChatGPT account')
    expect(changes).toHaveLength(2)
  })

  it('a forced read for a refused token that was replaced meanwhile answers the replacement, minting nothing', async () => {
    const reads: boolean[] = []
    let n = 0
    const source = new DotTokenSource(async (refresh) => {
      reads.push(refresh)
      return status(Date.now() / 1000 + 3600 + n++)
    })
    const first = await source.get()
    const [a, b] = await Promise.all([source.get(true, first.token), source.get(true, first.token)])
    expect(a).toBe(b)
    expect(a.token).not.toBe(first.token)
    // Refused later with the first token again: the kept one is already another.
    expect(await source.get(true, first.token)).toBe(a)
    expect(reads).toEqual([false, true])
  })

  it('passes a sign-in failure on, and reads again on the next call', async () => {
    let signedIn = false
    const source = new DotTokenSource(async () => (signedIn ? status(Date.now() / 1000 + 3600) : { authMethod: null, authToken: null }))
    await expect(source.get()).rejects.toThrow('Codex is not signed in')
    signedIn = true
    expect((await source.get()).identity.accountId).toBe(ACCOUNT)
  })
})

describe('codexAuthStatus', () => {
  it("asks Orbit's Codex connection for the sign-in with the token, and rejects as the call does", async () => {
    const jwt = fakeJwt()
    const calls: { method: string; params: unknown }[] = []
    const codex = {
      call: async <T,>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params })
        return { authMethod: 'chatgpt', authToken: jwt, requiresOpenaiAuth: true } as T
      },
    }
    expect(tokenFromAuthStatus(await codexAuthStatus(codex, true))).toBe(jwt)
    expect(calls).toEqual([{ method: 'getAuthStatus', params: { includeToken: true, refreshToken: true } }])
    const down = { call: () => Promise.reject(new Error('codex app-server exited (code 1)')) }
    await expect(codexAuthStatus(down, false)).rejects.toThrow('codex app-server exited (code 1)')
  })
})
