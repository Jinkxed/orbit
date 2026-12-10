// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { keychainReadArgs, keychainService, type Keychain } from '../../../src/main/openrouter/keychain'
import { ANOTHER_PROVIDERS_KEY, MORE_THAN_ONE_KEY, NOT_A_WHOLE_KEY, NOT_AN_OPENROUTER_KEY } from '../../../src/shared/openrouter'
import { OPENROUTER_AUTH_SCRIPT, OPENROUTER_NO_KEY } from '../../../src/main/openrouter/route'
import { createOpenRouter } from '../../../src/main/openrouter/service'
import { OPENROUTER_KEY_URL, OPENROUTER_REFUSED, parseUsage, readSpend } from '../../../src/main/openrouter/spend'

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef'
const SHELL_KEY = 'sk-or-v1-shellshellshellshell'

const KEY_DATA = {
  data: { label: 'Orbit', usage: 12.5, usage_daily: 0.75, usage_weekly: 3.25, usage_monthly: 9, limit: 50, limit_remaining: 37.5 },
}
const USAGE = { label: 'Orbit', total: 12.5, daily: 0.75, weekly: 3.25, monthly: 9, limit: 50, remaining: 37.5 }

/** An in-memory Keychain that records each call. */
function memoryKeychain(saved: string | null = null) {
  const calls: string[] = []
  let item = saved
  const keychain: Keychain = {
    readArgs: keychainReadArgs('Orbit OpenRouter'),
    read: async () => {
      calls.push('read')
      return item
    },
    save: async (key) => {
      calls.push(`save ${key}`)
      item = key
    },
    remove: async () => {
      calls.push('remove')
      item = null
    },
  }
  return { keychain, calls, item: () => item }
}

/** A promise with its resolve and reject in hand. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}

/**
 * A Keychain whose reads (and saves, with holdSaves) each wait until the test settles them; the rest finish at once.
 * With `thenReads` set, only the first read waits, and every later one answers it at once.
 */
function heldKeychain({ holdSaves = false, thenReads }: { holdSaves?: boolean; thenReads?: string | null } = {}) {
  const calls: string[] = []
  const reads: ReturnType<typeof deferred<string | null>>[] = []
  const saves: ReturnType<typeof deferred<void>>[] = []
  const keychain: Keychain = {
    readArgs: keychainReadArgs('Orbit OpenRouter'),
    read: () => {
      calls.push('read')
      if (thenReads !== undefined && reads.length > 0) return Promise.resolve(thenReads)
      const d = deferred<string | null>()
      reads.push(d)
      return d.promise
    },
    save: async (key) => {
      calls.push(`save ${key}`)
      if (!holdSaves) return
      const d = deferred<void>()
      saves.push(d)
      await d.promise
    },
    remove: async () => {
      calls.push('remove')
    },
  }
  return { keychain, calls, reads, saves }
}

/** A fetch that answers every call with `status` and `body` (or throws `error`), recording each key it was called with. */
function fakeFetch(answer: { status?: number; body?: unknown; error?: Error } = {}) {
  const keys: string[] = []
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(OPENROUTER_KEY_URL)
    keys.push(String((init?.headers as Record<string, string>)['Authorization']).replace(/^Bearer /, ''))
    if (answer.error) throw answer.error
    return new Response(JSON.stringify(answer.body ?? KEY_DATA), { status: answer.status ?? 200 })
  }) as unknown as typeof globalThis.fetch
  return { fetch, keys }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('readSpend', () => {
  it("reads the key's label, spend and limit, sending the key as a bearer token", async () => {
    const { fetch, keys } = fakeFetch()
    expect(await readSpend(KEY, fetch)).toEqual(USAGE)
    expect(keys).toEqual([KEY])
  })

  it('reads a key with no label or limit as nulls, and missing spend as zero', () => {
    expect(parseUsage({ data: { label: '', usage: 1, limit: null } })).toEqual({ label: null, total: 1, daily: 0, weekly: 0, monthly: 0, limit: null, remaining: null })
    expect(() => parseUsage({ error: 'nope' })).toThrow('OpenRouter answered without the key data')
  })

  it('a key OpenRouter refuses (401, 403) says so, and other failures say the status, never the key', async () => {
    for (const status of [401, 403]) {
      const err = await readSpend(KEY, fakeFetch({ status, body: { error: { message: 'No auth credentials found' } } }).fetch).catch((e: Error) => e)
      expect((err as Error).message).toBe(OPENROUTER_REFUSED)
    }
    const err = (await readSpend(KEY, fakeFetch({ status: 502, body: {} }).fetch).catch((e: Error) => e)) as Error
    expect(err.message).toBe("OpenRouter answered 502 reading the key's spend")
    expect(err.message).not.toContain(KEY)
  })

  it('refuses a redirect, so the key is never sent on to another host', async () => {
    const inits: (RequestInit | undefined)[] = []
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      inits.push(init)
      return new Response(JSON.stringify(KEY_DATA))
    }) as unknown as typeof globalThis.fetch
    await readSpend(KEY, fetch)
    expect(inits).toHaveLength(1)
    expect(inits[0]?.redirect).toBe('error')
  })

  it("cuts a key label longer than 120 characters, ending it with an ellipsis", () => {
    const long = 'L'.repeat(121)
    const label = parseUsage({ data: { label: long, usage: 0 } }).label!
    expect(label).toBe(`${'L'.repeat(120)}…`)
    expect(parseUsage({ data: { label: 'L'.repeat(120), usage: 0 } }).label).toBe('L'.repeat(120))
  })

  it("a network failure says the network's own reason", async () => {
    const offline = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND openrouter.ai') })
    await expect(readSpend(KEY, fakeFetch({ error: offline }).fetch)).rejects.toThrow('Could not reach OpenRouter: getaddrinfo ENOTFOUND openrouter.ai')
    await expect(readSpend(KEY, fakeFetch({ error: new Error('socket hang up') }).fetch)).rejects.toThrow('Could not reach OpenRouter: socket hang up')
  })
})

describe('createOpenRouter', () => {
  it('takes the saved key over the shell one, the shell one when none is saved, and none when neither is', async () => {
    const both = createOpenRouter({ keychain: memoryKeychain(KEY).keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch: fakeFetch().fetch, onChange: () => {} })
    expect((await both.status()).source).toBe('keychain')
    const shell = createOpenRouter({ keychain: memoryKeychain().keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch: fakeFetch().fetch, onChange: () => {} })
    expect((await shell.status()).source).toBe('shell')
    const blank = createOpenRouter({ keychain: memoryKeychain().keychain, env: { OPENROUTER_API_KEY: '  ' }, fetch: fakeFetch().fetch, onChange: () => {} })
    expect(await blank.status()).toEqual({ source: null, usage: null, error: null })
  })

  it("never reads the spend on status (the window reads it at launch), only on refresh, and reads the Keychain once for it", async () => {
    const { fetch, keys } = fakeFetch()
    const onChange = vi.fn()
    const { keychain, calls } = memoryKeychain(KEY)
    const openRouter = createOpenRouter({ keychain, env: {}, fetch, onChange })
    expect(await openRouter.status()).toEqual({ source: 'keychain', usage: null, error: null })
    await openRouter.status()
    await settle()
    expect(keys).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
    expect(calls.filter((c) => c === 'read')).toHaveLength(1)

    expect(await openRouter.refresh()).toEqual({ source: 'keychain', usage: USAGE, error: null })
    expect(keys).toEqual([KEY])
    expect(onChange).toHaveBeenCalledTimes(1)

    // Without a key nothing is read, refresh or not.
    const none = fakeFetch()
    const keyless = createOpenRouter({ keychain: memoryKeychain().keychain, env: {}, fetch: none.fetch, onChange })
    await keyless.status()
    expect(await keyless.refresh()).toEqual({ source: null, usage: null, error: null })
    expect(none.keys).toEqual([])
  })

  it("refresh reads the shell key's spend again, and a failed read says why with no usage", async () => {
    const onChange = vi.fn()
    const ok = createOpenRouter({ keychain: memoryKeychain().keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch: fakeFetch().fetch, onChange })
    expect(await ok.refresh()).toEqual({ source: 'shell', usage: USAGE, error: null })
    expect(onChange).toHaveBeenCalledTimes(1)
    const refused = createOpenRouter({ keychain: memoryKeychain(KEY).keychain, env: {}, fetch: fakeFetch({ status: 401, body: {} }).fetch, onChange })
    expect(await refused.refresh()).toEqual({ source: 'keychain', usage: null, error: OPENROUTER_REFUSED })
  })

  it('a paste with no key in it is refused, saying why, without touching the Keychain or the network', async () => {
    const { keychain, calls } = memoryKeychain()
    const { fetch, keys } = fakeFetch()
    const onChange = vi.fn()
    const openRouter = createOpenRouter({ keychain, env: {}, fetch, onChange })
    const refusals: [string, string][] = [
      ['', NOT_AN_OPENROUTER_KEY],
      ['hello', NOT_AN_OPENROUTER_KEY],
      ['sk-proj-abcdefghijkl', ANOTHER_PROVIDERS_KEY],
      ['OPENAI_API_KEY="sk-abcdefghijklmnop"', ANOTHER_PROVIDERS_KEY],
      ['sk-or-short', NOT_A_WHOLE_KEY],
      [`${KEY} ${KEY.replace('0123', '9876')}`, MORE_THAN_ONE_KEY],
    ]
    for (const [bad, why] of refusals) {
      const err = await openRouter.saveKey(bad).then(() => null, (e: unknown) => e as Error)
      expect(err?.message).toBe(why)
    }
    expect(calls).toEqual([])
    expect(keys).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a key pasted as copied (a .env line, quoted, Bearer, a comment after it) saves only the key, checked and sent bare', async () => {
    const pastes = [
      `OPENROUTER_API_KEY=${KEY}`,
      `export OPENROUTER_API_KEY="${KEY}"`,
      `OPENROUTER_API_KEY='${KEY}' # roadmap`,
      `"${KEY}"`,
      `Bearer ${KEY}`,
      `  ${KEY}\n`,
      // Nothing past the key reaches the Keychain's command line or OpenRouter, whatever follows it.
      `${KEY}" -w "x`,
      `${KEY}\nadd-generic-password -s other`,
    ]
    for (const pasted of pastes) {
      const { keychain, calls } = memoryKeychain()
      const { fetch, keys } = fakeFetch()
      const openRouter = createOpenRouter({ keychain, env: {}, fetch, onChange: () => {} })
      expect((await openRouter.saveKey(pasted)).source).toBe('keychain')
      expect(calls).toEqual([`save ${KEY}`])
      expect(keys).toEqual([KEY])
    }
  })

  it('a key OpenRouter refuses is not saved', async () => {
    const { keychain, calls } = memoryKeychain()
    const openRouter = createOpenRouter({ keychain, env: {}, fetch: fakeFetch({ status: 401, body: {} }).fetch, onChange: () => {} })
    await expect(openRouter.saveKey(KEY)).rejects.toThrow(OPENROUTER_REFUSED)
    expect(calls.filter((c) => c.startsWith('save'))).toEqual([])
    expect((await openRouter.status()).source).toBeNull()
  })

  it('a good key is checked, saved trimmed, and answered with its spend; removing it falls back to the shell key', async () => {
    const chain = memoryKeychain()
    const { fetch, keys } = fakeFetch()
    const onChange = vi.fn()
    const openRouter = createOpenRouter({ keychain: chain.keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch, onChange })
    expect(await openRouter.saveKey(`  ${KEY}\n`)).toEqual({ source: 'keychain', usage: USAGE, error: null })
    expect(chain.item()).toBe(KEY)
    expect(keys).toEqual([KEY])
    expect(onChange).toHaveBeenCalledTimes(1)

    expect(await openRouter.removeKey()).toEqual({ source: 'shell', usage: null, error: null })
    expect(chain.item()).toBeNull()
    // The shell key's spend is read in its place.
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3))
    expect(keys).toEqual([KEY, SHELL_KEY])
    expect(await openRouter.status()).toEqual({ source: 'shell', usage: USAGE, error: null })
  })

  it('a spend read begun before a removal never lands over it', async () => {
    let answer!: () => void
    const held = new Promise<void>((r) => (answer = r))
    const fetch = (async () => {
      await held
      return new Response(JSON.stringify(KEY_DATA))
    }) as unknown as typeof globalThis.fetch
    const openRouter = createOpenRouter({ keychain: memoryKeychain(KEY).keychain, env: {}, fetch, onChange: () => {} })
    const refreshing = openRouter.refresh()
    await settle()
    await openRouter.removeKey()
    answer()
    expect(await refreshing).toEqual({ source: null, usage: null, error: null })
  })

  it("a Keychain that cannot be read says why, and no key is in use (it may hold one), even beside a shell key", async () => {
    const keychain: Keychain = { readArgs: [], read: async () => Promise.reject(new Error('Could not read the OpenRouter key from the Keychain: denied')), save: vi.fn(), remove: vi.fn() }
    const openRouter = createOpenRouter({ keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch: fakeFetch().fetch, onChange: () => {} })
    expect(await openRouter.status()).toEqual({ source: null, usage: null, error: 'Could not read the OpenRouter key from the Keychain: denied' })
  })

  it('a Keychain read begun before a save never lands over it (the read found no key)', async () => {
    const chain = heldKeychain()
    const openRouter = createOpenRouter({ keychain: chain.keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    const refreshing = openRouter.refresh()
    await vi.waitFor(() => expect(chain.reads).toHaveLength(1))
    expect((await openRouter.saveKey(KEY)).source).toBe('keychain')
    chain.reads[0]!.resolve(null)
    await refreshing
    expect((await openRouter.status()).source).toBe('keychain')
  })

  it('a Keychain read begun before a removal never lands over it (the read found the key)', async () => {
    const chain = heldKeychain()
    const openRouter = createOpenRouter({ keychain: chain.keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    const refreshing = openRouter.refresh()
    await vi.waitFor(() => expect(chain.reads).toHaveLength(1))
    expect((await openRouter.removeKey()).source).toBeNull()
    chain.reads[0]!.resolve(KEY)
    await refreshing
    expect((await openRouter.status()).source).toBeNull()
  })

  it('a first Keychain read that fails after a save does not forget the save', async () => {
    const chain = heldKeychain({ thenReads: null })
    const openRouter = createOpenRouter({ keychain: chain.keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    const first = openRouter.status()
    await vi.waitFor(() => expect(chain.reads).toHaveLength(1))
    await openRouter.saveKey(KEY)
    chain.reads[0]!.reject(new Error('Could not read the OpenRouter key from the Keychain: denied'))
    expect((await first).error).toBe('Could not read the OpenRouter key from the Keychain: denied')
    // The save is still known: no read again (one would answer no key).
    expect(await openRouter.status()).toEqual({ source: 'keychain', usage: USAGE, error: null })
    expect(chain.calls.filter((c) => c === 'read')).toHaveLength(1)
  })

  it('saves and removals run one at a time, so the last one asked for wins', async () => {
    const chain = heldKeychain({ holdSaves: true })
    const openRouter = createOpenRouter({ keychain: chain.keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    const saving = openRouter.saveKey(KEY)
    await vi.waitFor(() => expect(chain.saves).toHaveLength(1))
    const removing = openRouter.removeKey()
    await settle()
    expect(chain.calls).toEqual([`save ${KEY}`])
    chain.saves[0]!.resolve()
    expect((await saving).source).toBe('keychain')
    expect((await removing).source).toBeNull()
    expect(chain.calls).toEqual([`save ${KEY}`, 'remove'])
    expect((await openRouter.status()).source).toBeNull()
  })

  it("routes OpenRouter's models by where the key is, Codex's own not at all, and refuses them with no key", async () => {
    const saved = createOpenRouter({ keychain: memoryKeychain(KEY).keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    expect(await saved.codexRoute('gpt-6.2-sol')).toBeUndefined()
    // One auth command for both sources: the saved key through `security` (the script's arguments), else the server's
    // shell key.
    const auth = {
      command: '/bin/sh',
      args: ['-c', OPENROUTER_AUTH_SCRIPT, 'orbit-openrouter', '/usr/bin/security', 'find-generic-password', '-s', 'Orbit OpenRouter', '-a', 'openrouter', '-w'],
    }
    expect(await saved.codexRoute('openrouter/auto-code')).toEqual({
      modelProvider: 'orbit-openrouter',
      providerConfig: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses', auth },
      keySource: 'keychain',
    })
    const shell = createOpenRouter({ keychain: memoryKeychain().keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch: fakeFetch().fetch, onChange: () => {} })
    const shellRoute = await shell.codexRoute('openrouter/auto')
    expect(shellRoute).toMatchObject({ keySource: 'shell', providerConfig: { auth } })
    expect(JSON.stringify(shellRoute)).not.toContain(SHELL_KEY)
    const none = createOpenRouter({ keychain: memoryKeychain().keychain, env: {}, fetch: fakeFetch().fetch, onChange: () => {} })
    await expect(none.codexRoute('openrouter/auto')).rejects.toThrow(OPENROUTER_NO_KEY)
  })
})

describe('createOpenRouter with a Keychain it cannot read', () => {
  const lockedKeychain = (): Keychain => ({
    readArgs: keychainReadArgs('Orbit OpenRouter'),
    read: async () => Promise.reject(new Error('User interaction is not allowed.')),
    save: async () => {},
    remove: async () => {},
  })

  // As the auth script does each request (exit 44 only falls back): the Keychain may hold a saved key, so the shell's
  // is never used, billed or shown in its place.
  it("never takes the shell's key in its place: runs are refused with why, and no spend is read", async () => {
    const { fetch } = fakeFetch()
    const service = createOpenRouter({ keychain: lockedKeychain(), env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch, onChange: () => {} })
    await expect(service.codexRoute('openrouter/auto-code')).rejects.toThrow('User interaction is not allowed.')
    expect(await service.refresh()).toEqual({ source: null, usage: null, error: 'User interaction is not allowed.' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('with no shell key, the same: refused with why the Keychain failed', async () => {
    const { fetch } = fakeFetch()
    const service = createOpenRouter({ keychain: lockedKeychain(), env: {}, fetch, onChange: () => {} })
    await expect(service.codexRoute('openrouter/auto')).rejects.toThrow('User interaction is not allowed.')
    expect(await service.refresh()).toEqual({ source: null, usage: null, error: 'User interaction is not allowed.' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('once the Keychain reads again, the saved key is in use and its spend shown', async () => {
    const { fetch, keys } = fakeFetch()
    let locked = true
    const keychain: Keychain = { ...lockedKeychain(), read: async () => (locked ? Promise.reject(new Error('User interaction is not allowed.')) : KEY) }
    const service = createOpenRouter({ keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch, onChange: () => {} })
    expect((await service.refresh()).source).toBeNull()
    locked = false
    expect(await service.refresh()).toEqual({ source: 'keychain', usage: USAGE, error: null })
    expect(keys).toEqual([KEY])
    expect((await service.codexRoute('openrouter/auto'))?.keySource).toBe('keychain')
  })
})

describe('createOpenRouter with usage reads off (ORBIT_USAGE=0, smoke)', () => {
  it('reads no spend on refresh or after a removal, yet a save still checks its key with OpenRouter', async () => {
    const { fetch, keys } = fakeFetch()
    const { keychain } = memoryKeychain()
    const service = createOpenRouter({ keychain, env: { OPENROUTER_API_KEY: SHELL_KEY }, fetch, onChange: () => {}, readsUsage: () => false })
    expect(await service.refresh()).toEqual({ source: 'shell', usage: null, error: null })
    expect(keys).toEqual([])
    await service.saveKey(KEY)
    expect(keys).toEqual([KEY])
    await service.removeKey()
    await settle()
    expect(keys).toEqual([KEY])
  })
})

describe('readSpend with a malformed key', () => {
  it('refuses a shell key that is not one (a newline in it) before fetch, never quoting it', async () => {
    const { fetch } = fakeFetch()
    const err = await readSpend(`${SHELL_KEY}\nX-Evil: 1`, fetch).catch((e: unknown) => e as Error)
    expect((err as Error).message).toBe(NOT_AN_OPENROUTER_KEY)
    expect((err as Error).message).not.toContain(SHELL_KEY)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('keychainService', () => {
  it("names the default data root's item plainly and any other root's its own, so a check never reads the real key", () => {
    const root = '/Users/someone/Library/Application Support/Orbit/Data'
    expect(keychainService(root, root)).toBe('Orbit OpenRouter')
    expect(keychainService(`${root}/`, root)).toBe('Orbit OpenRouter')
    const temp = keychainService('/private/tmp/orbit-check-1', root)
    expect(temp).toMatch(/^Orbit OpenRouter [0-9a-f]{12}$/)
    expect(keychainService('/private/tmp/orbit-check-2', root)).not.toBe(temp)
    expect(keychainService('/tmp/with "quote"', root)).not.toContain('"')
  })
})
