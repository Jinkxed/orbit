// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STANDING_REFRESH_AFTER_MS, type StandingAgent, type StandingSourceId, type StandingState } from '../../../src/shared/standing'
import type { StandingReader } from '../../../src/main/standing/types'
import { invalidateAfterScan, openableLink, STANDING_ID_MAX, standingHub, standingLink } from '../../../src/main/standing'
import { waitUntil } from '../../processes'

/** A standing agent with placeholder fields, `over` set. */
function agent(source: StandingSourceId, id: string, state: StandingState, over: Partial<StandingAgent> = {}): StandingAgent {
  return {
    key: `${source}:${id}`,
    provider: source.startsWith('claude') ? 'claude' : 'codex',
    source,
    name: id,
    schedule: '0 9 * * *',
    enabled: true,
    state,
    lastRun: null,
    nextRunAt: null,
    runs: [],
    opens: true,
    freshness: { kind: 'live' },
    ...over,
  }
}

/** A reader answering `agents` (or throwing `fails`), with links from `links` by key or `key#run`. */
function reader(id: StandingSourceId, agents: StandingAgent[], opts: { fails?: Error; links?: Record<string, string>; refresh?: () => Promise<void> } = {}): StandingReader {
  return {
    id,
    read: vi.fn(async () => {
      if (opts.fails) throw opts.fails
      return agents
    }),
    link: vi.fn(async (key: string, runId?: string) => opts.links?.[runId ? `${key}#${runId}` : key] ?? null),
    ...(opts.refresh ? { refresh: vi.fn(opts.refresh) } : {}),
  }
}

/** A hub over `readers` whose broadcasts are counted, at the clock `clock.now`. */
function hubOf(readers: StandingReader[], clock = { now: 0 }) {
  const onChange = vi.fn()
  return { hub: standingHub(readers, { onChange, now: () => clock.now }), onChange, clock }
}

describe('standingHub list', () => {
  it('turns each failing reader into its problem and keeps the others rows', async () => {
    const { hub } = hubOf([
      reader('claude-desktop', [agent('claude-desktop', 'standup', 'scheduled')]),
      reader('codex-app', [], { fails: new Error('codex.db has no automations table') }),
      reader('codex-cloud', [], { fails: new Error("Error invoking remote method 'x': Error: cloud list exited 1") }),
    ])
    const list = await hub.list()
    expect(list.agents.map((a) => a.key)).toEqual(['claude-desktop:standup'])
    expect(list.problems).toEqual([
      { source: 'codex-app', message: 'codex.db has no automations table' },
      { source: 'codex-cloud', message: 'cloud list exited 1' },
    ])
  })

  it('answers nothing, and no problem, with no readers or empty stores', async () => {
    expect(await hubOf([]).hub.list()).toEqual({ agents: [], problems: [] })
    expect(await hubOf([reader('claude-cloud', [])]).hub.list()).toEqual({ agents: [], problems: [] })
  })

  it('sorts needs-you, failed, running, then soonest next run, then newest last run, then name', async () => {
    const run = (at: string) => ({ id: at, at, result: 'ok' as const, opens: true })
    const { hub } = hubOf([
      reader('claude-desktop', [
        agent('claude-desktop', 'later', 'scheduled', { nextRunAt: '2026-12-05T09:00:00Z' }),
        agent('claude-desktop', 'paused-old', 'paused', { lastRun: run('2026-12-01T09:00:00Z') }),
        agent('claude-desktop', 'waits', 'needs-you'),
      ]),
      reader('codex-app', [
        agent('codex-app', 'sooner', 'scheduled', { nextRunAt: '2026-12-04T18:00:00Z' }),
        agent('codex-app', 'broke', 'failed', { nextRunAt: '2026-12-06T09:00:00Z' }),
        agent('codex-app', 'paused-new', 'paused', { lastRun: run('2026-12-03T09:00:00Z') }),
      ]),
      reader('codex-cloud', [
        agent('codex-cloud', 'working', 'running', { schedule: null, enabled: null }),
        agent('codex-cloud', 'b-never', 'done'),
        agent('codex-cloud', 'a-never', 'done'),
      ]),
    ])
    expect((await hub.list()).agents.map((a) => a.name)).toEqual([
      'waits',
      'broke',
      'working',
      'sooner',
      'later',
      'paused-new',
      'paused-old',
      'a-never',
      'b-never',
    ])
  })

  it('reads each source once, then answers from what it read', async () => {
    const readers = [reader('claude-desktop', [agent('claude-desktop', 'standup', 'scheduled')]), reader('codex-app', [])]
    const { hub, onChange } = hubOf(readers)
    await Promise.all([hub.list(), hub.list()])
    await hub.list()
    for (const r of readers) expect(r.read).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('standingHub held', () => {
  it('answers what the last reads hold and reads no source: nothing before any read, then what was read', async () => {
    const app = reader('codex-app', [agent('codex-app', 'nightly', 'running')])
    const desktop = reader('claude-desktop', [agent('claude-desktop', 'standup', 'scheduled')])
    const { hub } = hubOf([app, desktop])
    expect(await hub.held()).toEqual({ agents: [], problems: [] })
    expect(app.read).not.toHaveBeenCalled()
    await hub.invalidate('codex-app')
    expect((await hub.held()).agents.map((a) => a.key)).toEqual(['codex-app:nightly'])
    expect(desktop.read).not.toHaveBeenCalled()
    await hub.list()
    expect((await hub.held()).agents.map((a) => a.key).sort()).toEqual(['claude-desktop:standup', 'codex-app:nightly'])
  })
})

describe('standingHub invalidate', () => {
  it('reads only that source again, and tells the windows once only when what it read changed', async () => {
    let agents = [agent('codex-app', 'nightly', 'scheduled')]
    const app: StandingReader = { id: 'codex-app', read: vi.fn(async () => agents), link: async () => null }
    const desktop = reader('claude-desktop', [agent('claude-desktop', 'standup', 'scheduled')])
    const { hub, onChange } = hubOf([desktop, app])
    await hub.list()

    await hub.invalidate('codex-app')
    expect(app.read).toHaveBeenCalledTimes(2)
    expect(desktop.read).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()

    agents = [agent('codex-app', 'nightly', 'running')]
    await hub.invalidate('codex-app')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect((await hub.list()).agents.map((a) => [a.key, a.state])).toEqual([
      ['codex-app:nightly', 'running'],
      ['claude-desktop:standup', 'scheduled'],
    ])
    expect(app.read).toHaveBeenCalledTimes(3)
  })

  it("tells the windows of a source's first read when the store prompted it, so a window holding no list reads it then", async () => {
    const app = reader('codex-app', [agent('codex-app', 'nightly', 'running')])
    const desktop = reader('claude-desktop', [])
    const { hub, onChange } = hubOf([app, desktop])
    // A scan's end reads the store first: the windows are told once.
    await hub.invalidate('codex-app')
    await waitUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
    // The window's list then answers from it, first-reading only the source no one read; that read tells no one.
    expect((await hub.list()).agents.map((a) => a.key)).toEqual(['codex-app:nightly'])
    expect(app.read).toHaveBeenCalledTimes(1)
    expect(desktop.read).toHaveBeenCalledTimes(1)
    // The next read that changes nothing tells no one either.
    await hub.invalidate('codex-app')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('tells the windows of a first read a list() began when the store prompts one meanwhile', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const app: StandingReader = {
      id: 'codex-app',
      read: vi.fn(async () => {
        await gate
        return [agent('codex-app', 'nightly', 'running')]
      }),
      link: async () => null,
    }
    const { hub, onChange } = hubOf([app])
    const listed = hub.list()
    // The scan's end lands while the list's first read is under way.
    void hub.invalidate('codex-app')
    release()
    await listed
    await waitUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
  })

  it('tells the windows when a source starts failing, and when it recovers', async () => {
    let fails: Error | null = null
    const app: StandingReader = {
      id: 'codex-app',
      read: async () => {
        if (fails) throw fails
        return [agent('codex-app', 'nightly', 'scheduled')]
      },
      link: async () => null,
    }
    const { hub, onChange } = hubOf([app])
    await hub.list()
    fails = new Error('codex.db is locked')
    await hub.invalidate('codex-app')
    expect(await hub.list()).toEqual({ agents: [], problems: [{ source: 'codex-app', message: 'codex.db is locked' }] })
    fails = null
    await hub.invalidate('codex-app')
    expect((await hub.list()).agents).toHaveLength(1)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('never overlaps reads of one source: invalidates during a read read once more after it', async () => {
    let state: StandingState = 'scheduled'
    const gates: (() => void)[] = []
    let reads = 0
    const app: StandingReader = {
      id: 'codex-app',
      read: async () => {
        reads++
        const seen = state
        await new Promise<void>((resolve) => gates.push(resolve))
        return [agent('codex-app', 'nightly', seen)]
      },
      link: async () => null,
    }
    const { hub, onChange } = hubOf([app])
    const listed = hub.list()
    await waitUntil(() => expect(gates).toHaveLength(1))
    state = 'running'
    const first = hub.invalidate('codex-app')
    const second = hub.invalidate('codex-app')
    gates.shift()!()
    await waitUntil(() => expect(gates).toHaveLength(1))
    expect(reads).toBe(2)
    gates.shift()!()
    await Promise.all([listed, first, second])
    expect(reads).toBe(2)
    // The list waited for the newer read, so the windows already have it; the change is still told once.
    expect((await hub.list()).agents.map((a) => a.state)).toEqual(['running'])
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('never loses an invalidate that lands as a read ends: one from the change it told reads again', async () => {
    let n = 0
    const local: StandingReader = { id: 'codex-app', read: vi.fn(async () => [agent('codex-app', `a${n++}`, 'scheduled')]), link: async () => null }
    let again = true
    const hub = standingHub([local], {
      onChange: () => {
        // The first change told: something moved the store again just then.
        if (again) void hub.invalidate('codex-app')
        again = false
      },
    })
    await hub.list()
    await hub.invalidate('codex-app')
    await waitUntil(() => expect(local.read).toHaveBeenCalledTimes(3))
  })

  it('reads nothing for a source it has no reader for, and nothing once disposed', async () => {
    const app = reader('codex-app', [])
    const cloud = { ...reader('codex-cloud', []), dispose: vi.fn() }
    const { hub } = hubOf([app, cloud])
    await hub.invalidate('claude-desktop')
    await hub.dispose()
    expect(cloud.dispose).toHaveBeenCalledTimes(1)
    await hub.invalidate('codex-app')
    expect(app.read).not.toHaveBeenCalled()
  })

  it("settles its dispose only once every reader's dispose has (a fetch's process gone), for the quit to wait on", async () => {
    let finish = () => {}
    const stopping = new Promise<void>((resolve) => (finish = resolve))
    const cloud = { ...reader('codex-cloud', []), dispose: vi.fn(() => stopping) }
    const { hub } = hubOf([reader('codex-app', []), cloud])
    let settled = false
    const disposed = hub.dispose().then(() => (settled = true))
    await new Promise((r) => setTimeout(r, 10))
    expect(settled).toBe(false)
    finish()
    await disposed
    expect(settled).toBe(true)
  })
})

describe('standingHub refresh', () => {
  it('fetches a network source, then reads it again; a failing fetch is logged, not thrown', async () => {
    let tasks: StandingAgent[] = []
    const cloud: StandingReader = {
      id: 'codex-cloud',
      read: vi.fn(async () => tasks),
      link: async () => null,
      refresh: vi.fn(async () => {
        tasks = [agent('codex-cloud', 'task_1', 'running', { schedule: null, enabled: null })]
      }),
    }
    const broken = reader('claude-cloud', [agent('claude-cloud', 'routine', 'scheduled')], {
      refresh: async () => {
        throw new Error('offline')
      },
    })
    const local = reader('codex-app', [agent('codex-app', 'nightly', 'scheduled')])
    const { hub, onChange } = hubOf([cloud, broken, local])
    await hub.list()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await hub.refresh()
      expect(cloud.refresh).toHaveBeenCalledTimes(1)
      expect(broken.refresh).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith('[standing] claude-cloud refresh failed: offline')
    } finally {
      warn.mockRestore()
    }
    // The fetch changed the cloud list: told once. The local source, which has no fetch, was not read again.
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(local.read).toHaveBeenCalledTimes(1)
    expect((await hub.list()).agents.map((a) => a.key)).toEqual(['codex-cloud:task_1', 'codex-app:nightly', 'claude-cloud:routine'])
  })

  it(`fetches again only when forced or once the last fetch is ${STANDING_REFRESH_AFTER_MS / 60_000} minutes old`, async () => {
    const refresh = vi.fn(async () => {})
    const cloud: StandingReader = { ...reader('codex-cloud', []), refresh }
    const { hub, clock } = hubOf([cloud], { now: 1_000_000 })
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(1)
    clock.now += STANDING_REFRESH_AFTER_MS - 1
    await hub.refresh()
    await hub.refresh(false)
    expect(refresh).toHaveBeenCalledTimes(1)
    await hub.refresh(true)
    expect(refresh).toHaveBeenCalledTimes(2)
    clock.now += STANDING_REFRESH_AFTER_MS
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('counts a failed fetch as not fresh, so the next arrival fetches again, and a fetch that worked as fresh', async () => {
    // Like Codex Cloud: the fetch keeps its outcome, and read() throws when the last one failed.
    let fails = true
    let failed = false
    const refresh = vi.fn(async () => {
      failed = fails
    })
    const cloud: StandingReader = {
      id: 'codex-cloud',
      read: vi.fn(async () => {
        if (failed) throw new Error('Codex Cloud could not list tasks: not signed in')
        return []
      }),
      link: async () => null,
      refresh,
    }
    const { hub, clock } = hubOf([cloud], { now: 1_000_000 })
    await hub.refresh()
    expect((await hub.list()).problems).toHaveLength(1)
    clock.now += 1_000
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(2)
    fails = false
    clock.now += 1_000
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(3)
    expect((await hub.list()).problems).toEqual([])
    // That one worked: arrivals within the window fetch nothing.
    clock.now += 1_000
    await hub.refresh()
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('counts a fetch that threw as not fresh', async () => {
    const refresh = vi.fn(async () => {
      throw new Error('offline')
    })
    const cloud: StandingReader = { ...reader('codex-cloud', []), refresh }
    const { hub } = hubOf([cloud], { now: 1_000_000 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await hub.refresh()
      await hub.refresh()
    } finally {
      warn.mockRestore()
    }
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('forced, tells each fetch it is forced and reads every source again; not forced, only the ones it fetched', async () => {
    const refresh = vi.fn(async (_force?: boolean) => {})
    const cloud: StandingReader = { ...reader('codex-cloud', []), refresh }
    const desktop = reader('claude-desktop', [])
    const local = reader('codex-app', [])
    const { hub } = hubOf([cloud, desktop, local])
    await hub.list()
    await hub.refresh()
    expect(refresh).toHaveBeenLastCalledWith(false)
    expect([desktop.read, local.read].map((r) => vi.mocked(r).mock.calls.length)).toEqual([1, 1])
    await hub.refresh(true)
    expect(refresh).toHaveBeenLastCalledWith(true)
    expect([desktop.read, local.read].map((r) => vi.mocked(r).mock.calls.length)).toEqual([2, 2])
  })
})

describe('invalidateAfterScan', () => {
  it('holds saved routine failures for late windows after one local read, without fetching', async () => {
    const failure = agent('claude-cloud', 'report', 'failed')
    const refresh = vi.fn(async () => {})
    const cloud = reader('claude-cloud', [failure], { refresh })
    const { hub } = hubOf([cloud])
    invalidateAfterScan(hub, false)
    invalidateAfterScan(hub, true)
    await waitUntil(async () => expect((await hub.held()).agents).toEqual([failure]))
    invalidateAfterScan(hub, false)
    expect(cloud.read).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })


  it("reads the Codex app's automations again at every scan's end, and Claude desktop's tasks when the scan read Claude", async () => {
    const desktop = reader('claude-desktop', [])
    const local = reader('codex-app', [])
    const cloud = reader('claude-cloud', [])
    const { hub } = hubOf([desktop, local, cloud])
    await hub.list()
    invalidateAfterScan(hub, false)
    await waitUntil(() => expect(local.read).toHaveBeenCalledTimes(2))
    expect(desktop.read).toHaveBeenCalledTimes(1)
    invalidateAfterScan(hub, true)
    await waitUntil(() => expect([vi.mocked(desktop.read).mock.calls.length, vi.mocked(local.read).mock.calls.length]).toEqual([2, 3]))
    expect(cloud.read).toHaveBeenCalledTimes(1)
  })
})

describe('standingLink', () => {
  const readers = [
    reader('claude-desktop', [], { links: { standup: 'claude://code/scheduled?task=standup' } }),
    reader('codex-app', [], { links: { nightly: 'codex://automations/nightly', 'nightly#t1': 'codex://threads/t1', 'with:colon': 'codex://automations' } }),
  ]

  it("asks the reader the key's source names, with the run when there is one", async () => {
    await expect(standingLink(readers, 'claude-desktop:standup')).resolves.toBe('claude://code/scheduled?task=standup')
    await expect(standingLink(readers, 'codex-app:nightly')).resolves.toBe('codex://automations/nightly')
    await expect(standingLink(readers, 'codex-app:nightly', 't1')).resolves.toBe('codex://threads/t1')
    await expect(standingLink(readers, 'codex-app:nightly', null)).resolves.toBe('codex://automations/nightly')
    // Only the first colon splits: an id may hold one.
    await expect(standingLink(readers, 'codex-app:with:colon')).resolves.toBe('codex://automations')
    // Each reader is asked with the id alone: the source prefix is the hub's, never the reader's.
    expect(readers[0]!.link).toHaveBeenCalledWith('standup', undefined)
    expect(readers[1]!.link).toHaveBeenCalledWith('nightly', 't1')
  })

  it('rejects a key no reader has, or one its reader has no link for', async () => {
    await expect(standingLink(readers, 'codex-cloud:task_1')).rejects.toThrow('No source reads codex-cloud agents')
    await expect(standingLink(readers, 'codex-app:gone')).rejects.toThrow('This agent has nothing to open.')
  })

  it('rejects a bad key or run id without asking any reader', async () => {
    const fresh = [reader('codex-app', [], { links: { nightly: 'codex://automations/nightly' } })]
    for (const key of [undefined, null, 42, '', 'no-colon', ':nightly', 'codex-app:', 'x'.repeat(STANDING_ID_MAX + 1), { key: 'codex-app:nightly' }]) {
      await expect(standingLink(fresh, key)).rejects.toThrow('Invalid agent key')
    }
    for (const runId of [42, '', 'r'.repeat(STANDING_ID_MAX + 1)]) {
      await expect(standingLink(fresh, 'codex-app:nightly', runId)).rejects.toThrow('Invalid run id')
    }
    expect(fresh[0]!.link).not.toHaveBeenCalled()
  })
})

describe('openableLink', () => {
  it("passes an app's link or an https page, and refuses every other scheme", () => {
    expect(openableLink('claude://code/continue?session=x')).toBe('claude://code/continue?session=x')
    expect(openableLink('codex://threads/t1')).toBe('codex://threads/t1')
    expect(openableLink('https://chatgpt.com/codex/tasks/task_1')).toBe('https://chatgpt.com/codex/tasks/task_1')
    expect(() => openableLink('file:///etc/passwd')).toThrow('Orbit does not open file: links.')
    expect(() => openableLink('javascript:alert(1)')).toThrow('Orbit does not open javascript: links.')
    expect(() => openableLink('http://example.com')).toThrow('Orbit does not open http: links.')
    expect(() => openableLink('not a link')).toThrow('This agent has no link Orbit can open.')
  })
})
