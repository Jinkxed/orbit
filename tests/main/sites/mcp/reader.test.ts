import { describe, expect, it, vi } from 'vitest'
import { siteCollectionsReader } from '../../../../src/main/sites/mcp/reader'
import { ToolCallError } from '../../../../src/main/sites/mcp/types'
import type { OpenCli } from '../../../../src/main/sites/mcp/types'
import type { SiteCli } from '../../../../src/shared/siteCollections'
import { deferred } from '../../../deferred'
import { standInCli } from './standIn'

const NOW = new Date('2026-12-07T12:00:00.000Z')

function readerOver(clis: Partial<Record<SiteCli, ReturnType<typeof standInCli> | 'missing' | Error>>) {
  const onChange = vi.fn()
  const open: OpenCli = async (cli) => {
    const c = clis[cli]
    if (c === undefined || c === 'missing') return null
    if (c instanceof Error) throw c
    return c.open()
  }
  return { reader: siteCollectionsReader({ open, onChange, now: () => NOW }), onChange }
}

describe('siteCollectionsReader', () => {
  it('checks only recent collection contracts for this provider and never reopens a CLI for discovery', async () => {
    let now = NOW
    const claude = standInCli([{ name: 'example', connector: true, stores: [{ prefix: 'demo' }] }])
    const reader = siteCollectionsReader({ open: async cli => {
      if (cli === 'codex') throw new Error('Other provider unavailable')
      return cli === 'claude' ? claude.open() : null
    }, now: () => now })
    expect(reader.collectionHint!('claude', false)).toBe(false)
    await reader.refresh()
    for (let i = 0; i < 10; i++) expect(reader.collectionHint!('claude', true)).toBe(true)
    expect(reader.collectionHint!('codex', true)).toBe(false)
    now = new Date(NOW.getTime() + 600_000)
    expect(reader.collectionHint!('claude', true)).toBe(false)
    expect(claude.stats).toEqual({ opened: 1, closed: 1 })
    await reader.dispose()
  })

  it('shows nothing before a read and with no site collection installed', async () => {
    const claude = standInCli([])
    const { reader } = readerOver({ claude, codex: 'missing' })
    expect(reader.read()).toEqual([])
    expect(await reader.refresh()).toEqual({ changed: false, ok: true })
    expect(reader.read()).toEqual([])
    expect(claude.stats).toEqual({ opened: 1, closed: 1 })
  })

  it('lists every site of a collection, newest first, with what the section offers', async () => {
    const claude = standInCli([{ name: 'claude.ai Acme Sites', connector: true, serverName: 'acme', stores: [{ prefix: 'staff', breaks: true }] }])
    const { reader } = readerOver({ claude, codex: 'missing' })
    expect(await reader.refresh()).toEqual({ changed: true, ok: true })
    const [c] = reader.read()
    expect(c).toMatchObject({
      key: 'mcp:claude:claude.ai Acme Sites:staff',
      identity: 'mcp-server:acme:staff',
      label: 'Acme Sites',
      via: 'claude',
      error: null,
      readAt: NOW.toISOString(),
      hasMine: true,
      canChangeTitle: true,
      canChangeAddress: true,
      addressBreaksLinks: true,
    })
    expect(c!.sites.map((s) => [s.key, s.title, s.url])).toEqual([
      ['mcp:claude:claude.ai Acme Sites:staff:s2', 'Launch notes', 'https://launch.example.test/'],
      ['mcp:claude:claude.ai Acme Sites:staff:s3', 'Draft', null],
      ['mcp:claude:claude.ai Acme Sites:staff:s1', 'Q3 plan', 'https://q3-plan.example.test/'],
    ])
  })

  it('offers no change in a collection without the optional tools, and no switch when no site says whose it is', async () => {
    const sites = [{ id: 'a', title: 'A', name: 'a', url: 'https://a.example.test/', updatedAt: '2026-12-01T00:00:00Z' }]
    const claude = standInCli([{ name: 'plain', stores: [{ change: false, sites }] }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    expect(reader.read()[0]).toMatchObject({ label: 'plain', canChangeTitle: false, canChangeAddress: false, hasMine: false })
  })

  it('makes each prefix of one server its own section, labeled by the list tool title, else server and prefix', async () => {
    const claude = standInCli([{ name: 'acme', stores: [{ prefix: 'staff' }, { prefix: 'customer', title: 'Customer sites' }] }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    expect(reader.read().map((c) => [c.key, c.label, c.sites.length])).toEqual([
      ['mcp:claude:acme:staff', 'acme · staff', 3],
      ['mcp:claude:acme:customer', 'Customer sites', 3],
    ])
  })

  it('calls a server both CLIs have through Claude, and one only Codex has through Codex', async () => {
    const claude = standInCli([{ name: 'shared', serverName: 'acme' }])
    const codex = standInCli([
      { name: 'acme-in-codex', serverName: 'acme' },
      { name: 'other', serverName: 'other-host', stores: [{ prefix: 'team' }] },
    ])
    const { reader } = readerOver({ claude, codex })
    await reader.refresh()
    expect(reader.read().map((c) => [c.key, c.via])).toEqual([
      ['mcp:codex:other:team', 'codex'],
      ['mcp:claude:shared:', 'claude'],
    ])
    expect(codex.stores.get('acme-in-codex')![0]!.calls).toEqual([])
  })

  it("calls through Codex when this Claude can't call tools, and says why when no CLI can", async () => {
    const cannot = "this Claude Code version can't call tools for Orbit. Update Claude Code."
    const claude = standInCli([{ name: 'shared', serverName: 'acme' }, { name: 'only-claude', serverName: 'solo' }], { cannotCall: cannot })
    const codex = standInCli([{ name: 'acme-in-codex', serverName: 'acme' }])
    const { reader } = readerOver({ claude, codex })
    await reader.refresh()
    expect(reader.read().map((c) => [c.key, c.error])).toEqual([
      ['mcp:codex:acme-in-codex:', null],
      ['mcp:claude:only-claude:', `Couldn't read only-claude: ${cannot}`],
    ])
  })

  it('says a collection whose list breaks the contract cannot be read, never showing it empty', async () => {
    const claude = standInCli([{ name: 'odd', stores: [{ broken: true }] }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    expect(reader.read()[0]).toMatchObject({ sites: [], readAt: null, error: "Couldn't read odd: its list_sites result isn't a site list" })
  })

  it('keeps the last list with where to sign in when a server read before now needs a sign-in', async () => {
    const claude = standInCli([{ name: 'claude.ai Acme Sites', connector: true }, { name: 'local-sites' }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    claude.set('claude.ai Acme Sites', { status: 'needs-auth' })
    claude.set('local-sites', { status: 'needs-auth' })
    // A collection's own error is no failed read: the next arrival within SITES_REFRESH_AFTER_MS starts no CLI.
    expect(await reader.refresh()).toEqual({ changed: true, ok: true })
    expect(reader.read().map((c) => [c.label, c.sites.length, c.readAt, c.error])).toEqual([
      ['Acme Sites', 3, NOW.toISOString(), 'Sign in to Acme Sites: claude.ai Settings > Connectors.'],
      ['local-sites', 3, NOW.toISOString(), 'Sign in to local-sites: run /mcp in Claude Code and choose local-sites.'],
    ])
  })

  it('drops a collection whose server is gone, and says why when the CLI could not start', async () => {
    let claude = standInCli([{ name: 'acme' }])
    let fail: Error | null = null
    const open: OpenCli = async () => {
      if (fail) throw fail
      return claude.open()
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    fail = new Error('claude exited (code 1)')
    expect(await reader.refresh(true)).toEqual({ changed: true, ok: false })
    expect(reader.read()[0]).toMatchObject({ label: 'acme', error: "Couldn't read acme: claude exited (code 1)" })
    expect(reader.read()[0]!.sites).toHaveLength(3)
    // The server removed from Claude's config: gone from the page too.
    fail = null
    claude = standInCli([])
    await reader.refresh(true)
    expect(reader.read()).toEqual([])
  })

  it('changes a title and an address through the CLI, refusals in the server words, and tells the windows', async () => {
    const claude = standInCli([{ name: 'acme', stores: [{ breaks: true }] }])
    const { reader, onChange } = readerOver({ claude })
    await reader.refresh()
    const key = reader.read()[0]!.key
    expect(await reader.changeTitle(key, 's1', 'Q3 plan, final')).toMatchObject({ key: `${key}:s1`, title: 'Q3 plan, final' })
    expect(reader.read()[0]!.sites[0]).toMatchObject({ id: 's1', title: 'Q3 plan, final' })
    expect(onChange).toHaveBeenCalledTimes(1)

    await expect(reader.changeTitle(key, 's1', 'taken')).rejects.toThrow('That title is not allowed here.')
    await expect(reader.changeAddress(key, 's1', 'q3-final', false)).rejects.toThrow('confirm it first')
    expect(await reader.changeAddress(key, 's1', 'q3-final', true)).toMatchObject({ url: 'https://q3-final.example.test/' })
    await expect(reader.changeAddress(key, 's2', 'q3-final', true)).rejects.toThrow('The address q3-final is taken.')
    expect(claude.stores.get('acme')![0]!.calls.filter((c) => c.name !== 'list_sites').map((c) => c.args)).toEqual([
      { id: 's1', title: 'Q3 plan, final' },
      { id: 's1', title: 'taken' },
      { id: 's1', name: 'q3-final', confirmOldLinkBreaks: true },
      { id: 's2', name: 'q3-final', confirmOldLinkBreaks: true },
    ])
    expect(claude.stats.opened).toBe(claude.stats.closed)
  })

  it('refuses a change where the collection offers none, and says where to sign in when its server needs one', async () => {
    const claude = standInCli([{ name: 'claude.ai Acme', connector: true, stores: [{ change: false }] }, { name: 'b' }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    const [acme, b] = reader.read()
    await expect(reader.changeTitle(acme!.key, 's1', 'x')).rejects.toThrow("can't change a site's title")
    claude.set('b', { status: 'needs-auth' })
    await expect(reader.changeTitle(b!.key, 's1', 'x')).rejects.toThrow('Sign in to b: run /mcp in Claude Code and choose b.')
    await expect(reader.changeTitle('mcp:claude:gone:', 's1', 'x')).rejects.toThrow('This collection is no longer listed.')
  })

  it('joins a read already running, and a forced one stops it', async () => {
    const claude = standInCli([{ name: 'acme' }])
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const open: OpenCli = async (_cli, signal) => {
      await Promise.race([held, new Promise((r) => signal.addEventListener('abort', r))])
      return claude.open()
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    const first = reader.refresh()
    expect(reader.refresh()).toBe(first)
    const forced = reader.refresh(true)
    expect(forced).not.toBe(first)
    release()
    expect(await first).toEqual({ changed: false, ok: null })
    expect(await forced).toEqual({ changed: true, ok: true })
    expect(reader.read()).toHaveLength(1)
    await reader.dispose()
    expect(await reader.refresh()).toEqual({ changed: false, ok: null })
  })

  it('shows a collection once when it moves from one CLI to the other, under the same identity (its sites keep their groups)', async () => {
    const claude = standInCli([{ name: 'claude.ai Acme', connector: true, serverName: 'acme' }])
    const codex = standInCli([{ name: 'acme-in-codex', serverName: 'acme' }])
    const { reader } = readerOver({ claude, codex })
    await reader.refresh()
    expect(reader.read().map((c) => [c.key, c.identity])).toEqual([['mcp:claude:claude.ai Acme:', 'mcp-server:acme:']])
    claude.set('claude.ai Acme', { status: 'needs-auth' })
    await reader.refresh(true)
    expect(reader.read().map((c) => [c.key, c.identity, c.error])).toEqual([['mcp:codex:acme-in-codex:', 'mcp-server:acme:', null]])
  })

  it('keeps two servers of one CLI apart even when they run the same software, down to the identity their groups use', async () => {
    const claude = standInCli([
      { name: 'acme prod', serverName: 'acme' },
      { name: 'acme staging', serverName: 'acme' },
    ])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    expect(reader.read().map((c) => [c.key, c.identity])).toEqual([
      ['mcp:claude:acme prod:', 'mcp:claude:acme prod:'],
      ['mcp:claude:acme staging:', 'mcp:claude:acme staging:'],
    ])
  })

  it('keeps a collection whose server is down or still starting, with its last list and why', async () => {
    const claude = standInCli([{ name: 'acme' }, { name: 'beta' }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    claude.set('acme', { status: 'unavailable' })
    claude.set('beta', { status: 'pending' })
    await reader.refresh(true)
    expect(reader.read().map((c) => [c.label, c.sites.length, c.error])).toEqual([
      ['acme', 3, "Couldn't read acme: its server isn't connected right now."],
      ['beta', 3, "Couldn't read beta: its server isn't connected right now."],
    ])
  })

  it.each(['before', 'after'])('keeps a save finishing %s a server replacement out of the new listing', async timing => {
    const original = standInCli([{ name: 'pages', serverName: 'first' }])
    const replacement = standInCli([{ name: 'pages', serverName: 'second' }])
    let current = original
    const saving = deferred()
    const saved = deferred()
    const listing = deferred()
    const listed = deferred()
    const reader = siteCollectionsReader({ open: async cli => {
      if (cli !== 'claude') return null
      const provider = current
      const session = await provider.open()
      return {
        ...session,
        call: async (server, tool, args) => {
          const answer = await session.call(server, tool, args)
          if (provider === replacement) {
            listing.resolve()
            await listed.promise
          } else if (tool !== 'list_sites') {
            saving.resolve()
            await saved.promise
          }
          return answer
        },
      }
    } })
    await reader.refresh()
    const { key, identity } = reader.read()[0]!
    const change = reader.changeTitle(key, 's1', 'Old server edit', identity)
    await saving.promise
    current = replacement
    const refresh = reader.refresh(true)
    await listing.promise
    if (timing === 'before') {
      saved.resolve()
      await change
    }
    listed.resolve()
    await refresh
    saved.resolve()
    await change
    expect(reader.read()[0]!.sites.find(s => s.id === 's1')!.title).not.toBe('Old server edit')
    const opens = replacement.stats.opened
    await expect(reader.changeTitle(key, 's1', 'Stale edit', identity)).rejects.toThrow('collection changed')
    await expect(reader.changeAddress(key, 's1', 'stale', true, identity)).rejects.toThrow('collection changed')
    expect(replacement.stats.opened).toBe(opens)
  })

  it('keeps a change that lands while a read runs over the older list that read found', async () => {
    const claude = standInCli([{ name: 'acme' }])
    let held: Promise<void> | null = null
    let listing!: () => void
    const listed = new Promise<void>((r) => (listing = r))
    const open: OpenCli = async () => {
      const session = await claude.open()
      const hold = held
      if (!hold) return session
      // The read's list: what the server had when asked, answered only once `hold` resolves.
      return {
        ...session,
        call: async (server, tool, args) => {
          const result = await session.call(server, tool, args)
          if (tool === 'list_sites') {
            listing()
            await hold
          }
          return result
        },
      }
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    const key = reader.read()[0]!.key
    let release!: () => void
    held = new Promise((r) => (release = r))
    const reading = reader.refresh(true)
    await listed
    held = null
    await reader.changeTitle(key, 's1', 'Changed meanwhile')
    release()
    expect(await reading).toEqual({ changed: true, ok: true })
    expect(reader.read()[0]!.sites.find((s) => s.id === 's1')!.title).toBe('Changed meanwhile')
  })

  it("drops a collection its connected server no longer offers, and keeps another's apart from a server of the same software", async () => {
    const claude = standInCli([
      { name: 'prod', serverName: 'acme' },
      { name: 'staging', serverName: 'acme' },
    ])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    claude.set('staging', { status: 'needs-auth' })
    await reader.refresh(true)
    expect(reader.read().map((c) => [c.key, c.error])).toEqual([
      ['mcp:claude:prod:', null],
      ['mcp:claude:staging:', 'Sign in to staging: run /mcp in Claude Code and choose staging.'],
    ])
    // Signed in again, and offering a `team_` collection in place of the bare one: the bare one goes.
    claude.set('staging', { status: 'connected', stores: [{ prefix: 'team' }] })
    await reader.refresh(true)
    expect(reader.read().map((c) => [c.key, c.error])).toEqual([
      ['mcp:claude:prod:', null],
      ['mcp:claude:staging:team', null],
    ])
  })

  it('reads a list the CLI could not tell was whole, and counts the read as not fresh', async () => {
    const claude = standInCli([{ name: 'acme' }], { partial: "Claude Code hadn't loaded its claude.ai connectors yet" })
    const { reader } = readerOver({ claude })
    expect(await reader.refresh()).toEqual({ changed: true, ok: false })
    expect(reader.read().map((c) => [c.key, c.sites.length])).toEqual([['mcp:claude:acme:', 3]])
    expect(reader.problems()).toEqual([{ via: 'claude', message: "Couldn't check Claude Code for site collections: Claude Code hadn't loaded its claude.ai connectors yet" }])
  })

  it('says an installed CLI could not be checked even before it showed any collection', async () => {
    const { reader } = readerOver({ claude: new Error('claude exited (code 1)'), codex: 'missing' })
    expect(await reader.refresh()).toEqual({ changed: true, ok: false })
    expect(reader.read()).toEqual([])
    expect(reader.problems()).toEqual([{ via: 'claude', message: "Couldn't check Claude Code for site collections: claude exited (code 1)" }])
  })

  it('drops a collection a connected server no longer offers even when the list may be missing other servers', async () => {
    const claude = standInCli([{ name: 'acme' }])
    let partial: string | undefined
    const open: OpenCli = async (cli) => {
      if (cli !== 'claude') return null
      const session = await claude.open()
      return { ...session, servers: async (only) => ({ ...(await session.servers(only)), partial: partial ?? null }) }
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    partial = 'connectors not loaded'
    claude.set('acme', { stores: [{ prefix: 'team' }] })
    await reader.refresh(true)
    expect(reader.read().map((c) => c.key)).toEqual(['mcp:claude:acme:team'])
  })

  it('reads results wrapped as { data }', async () => {
    const claude = standInCli([{ name: 'acme', stores: [{ envelope: true }] }])
    const { reader } = readerOver({ claude })
    await reader.refresh()
    expect(reader.read()[0]).toMatchObject({ error: null })
    expect(reader.read()[0]!.sites.map((s) => s.id)).toEqual(['s2', 's3', 's1'])
    expect(await reader.changeTitle(reader.read()[0]!.key, 's1', 'Wrapped')).toMatchObject({ title: 'Wrapped' })
  })

  it("says where to sign in when the CLI says the server's sign-in is missing", async () => {
    const claude = standInCli([{ name: 'claude.ai Acme', connector: true }])
    const open: OpenCli = async () => {
      const session = await claude.open()
      return { ...session, call: () => Promise.reject(new ToolCallError('MCP server claude_ai_Acme requires authentication')) }
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    expect(reader.read()[0]!.error).toBe('Sign in to Acme: claude.ai Settings > Connectors.')
  })

  it('refuses a change when its CLI is gone, cannot list, or the collection changed since it was read', async () => {
    let claude = standInCli([{ name: 'acme', serverName: 'acme' }])
    let opened: OpenCli = async () => claude.open()
    const reader = siteCollectionsReader({ open: (cli, signal) => opened(cli, signal), now: () => NOW })
    await reader.refresh()
    const key = reader.read()[0]!.key
    opened = async () => null
    await expect(reader.changeTitle(key, 's1', 'x')).rejects.toThrow('Claude Code is not installed.')
    opened = async () => ({ ...(await claude.open()), servers: () => Promise.reject(new Error('mcp_status failed')) })
    await expect(reader.changeTitle(key, 's1', 'x')).rejects.toThrow('mcp_status failed')
    // The same name now runs other software: no write reaches it.
    claude = standInCli([{ name: 'acme', serverName: 'other' }])
    opened = async () => claude.open()
    await expect(reader.changeTitle(key, 's1', 'x')).rejects.toThrow('Acme changed since it was read'.replace('Acme', 'acme'))
    expect(claude.stores.get('acme')![0]!.calls).toEqual([])
  })

  it('stops a change under way when Orbit quits, and starts none after', async () => {
    const claude = standInCli([{ name: 'acme' }])
    let release!: () => void
    const hold = new Promise<void>((r) => (release = r))
    let calling!: () => void
    const called = new Promise<void>((r) => (calling = r))
    let reading = true
    const open: OpenCli = async (cli, signal) => {
      if (cli !== 'claude') return null
      const session = await claude.open()
      if (reading) return session
      // The change's call waits on `hold` until its job is stopped.
      const stopped = new Promise((_r, reject) => {
        const stop = () => reject(new Error('stopped'))
        if (signal.aborted) stop()
        else signal.addEventListener('abort', stop, { once: true })
      })
      return {
        ...session,
        call: () => {
          calling()
          return Promise.race([hold.then(() => ({})), stopped])
        },
      }
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    reading = false
    const change = reader.changeTitle(reader.read()[0]!.key, 's1', 'x')
    await called
    await reader.dispose()
    await expect(change).rejects.toThrow('stopped')
    await expect(reader.changeTitle(reader.read()[0]!.key, 's1', 'x')).rejects.toThrow('Orbit is quitting.')
    release()
    // Every session it opened was stopped (the change's on the abort, and again as its job ended: a no-op).
    expect(claude.stats.closed).toBeGreaterThanOrEqual(claude.stats.opened)
  })

  it("shows a server's refusal in its own words even when it mentions logging in", async () => {
    const claude = standInCli([{ name: 'acme' }])
    const open: OpenCli = async () => {
      const session = await claude.open()
      return { ...session, call: async (server, tool, args) => (tool === 'update_site_name' ? Promise.reject(new ToolCallError('The address login-help is taken.')) : session.call(server, tool, args)) }
    }
    const reader = siteCollectionsReader({ open, now: () => NOW })
    await reader.refresh()
    await expect(reader.changeAddress(reader.read()[0]!.key, 's1', 'login-help', true)).rejects.toThrow(/^The address login-help is taken\.$/)
  })
})
