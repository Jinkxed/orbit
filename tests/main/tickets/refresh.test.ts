import { describe, expect, it, vi } from 'vitest'
import { ConnectorsUnavailableError, type Housekeeper, type HousekeepingResult } from '../../../src/main/housekeeping/types'
import { TICKETS_PER_REFRESH, TICKET_REFRESH_MS, TicketRefresher, type TicketRefresherDeps } from '../../../src/main/tickets/refresh'

const lookups = (ids: string[]) => ids.map((id) => ({ id, uuid: null }))

type Tickets = { id: string; status: string; statusType: string }[]

function fakeHousekeeper(reply: () => Promise<Tickets>) {
  const run = vi.fn(async (_task: string, _input: string) => {
    const tickets = await reply()
    return { value: { tickets }, model: 'claude-haiku-5-5', backend: 'claude', ms: 5 } as HousekeepingResult<unknown>
  })
  const dispose = vi.fn()
  return { hk: { run, dispose } as unknown as Housekeeper, run, dispose }
}

function setup(opts: { ids?: string[]; reply?: () => Promise<Tickets>; off?: boolean; changed?: boolean } = {}) {
  const { hk, run, dispose } = fakeHousekeeper(opts.reply ?? (async () => []))
  const openIds = vi.fn((_limit: number) => opts.ids ?? ['SAMPLE-5001', 'SAMPLE-5002'])
  const apply = vi.fn((_asked: string[], _states: unknown, _at: number) => opts.changed ?? true)
  const onChange = vi.fn()
  const log = vi.fn()
  const deps: TicketRefresherDeps = { openTickets: (limit) => lookups(openIds(limit)), apply, log, now: () => 1_000 }
  const refresher = new TicketRefresher(() => (opts.off ? null : hk), onChange, deps)
  return { refresher, run, dispose, openIds, apply, onChange, log }
}

describe('TicketRefresher', () => {
  it('catches up once after hidden intervals, even if hidden while waiting for a slot', async () => {
    vi.useFakeTimers()
    let active = true
    const { hk, run } = fakeHousekeeper(async () => [])
    let slots = 0
    const refresher = new TicketRefresher(() => hk, vi.fn(), {
      openTickets: () => lookups(['SAMPLE-5001']),
      apply: () => false,
      active: () => active,
      limit: async (fn) => {
        if (++slots === 1) active = false
        return fn()
      },
    })
    try {
      refresher.start()
      await vi.advanceTimersByTimeAsync(TICKET_REFRESH_MS * 3)
      refresher.resume()
      expect(slots).toBe(1)
      expect(run).not.toHaveBeenCalled()
      active = true
      refresher.resume()
      expect(run).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(0)
      refresher.resume()
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      refresher.dispose()
      vi.useRealTimers()
    }
  })

  it('no housekeeper, no call', async () => {
    const { refresher, run, openIds, apply, onChange } = setup({ off: true })
    expect(await refresher.refreshNow()).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(openIds).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('no open tickets, no call', async () => {
    const { refresher, run, openIds, apply } = setup({ ids: [] })
    expect(await refresher.refreshNow()).toBe(false)
    expect(openIds).toHaveBeenCalledWith(TICKETS_PER_REFRESH)
    expect(run).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  })

  it('applies returned states and calls onChange once', async () => {
    const { refresher, run, apply, onChange } = setup({
      reply: async () => [
        { id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' },
        { id: 'SAMPLE-5002', status: 'In Progress', statusType: 'started' },
      ],
    })
    expect(await refresher.refreshNow()).toBe(true)
    expect(run).toHaveBeenCalledWith('tickets', 'SAMPLE-5001\nSAMPLE-5002')
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(
      ['SAMPLE-5001', 'SAMPLE-5002'],
      [
        { id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' },
        { id: 'SAMPLE-5002', status: 'In Progress', statusType: 'started' },
      ],
      1_000,
    )
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('states that change nothing do not call onChange', async () => {
    const { refresher, apply, onChange } = setup({
      changed: false,
      reply: async () => [{ id: 'SAMPLE-5001', status: 'Todo', statusType: 'unstarted' }],
    })
    expect(await refresher.refreshNow()).toBe(false)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
  })

  // The store drops states for ids not asked about (applyTicketStates, tests/main/store/tickets.test.ts).
  it('hands the store every state found with the ids asked, for it to drop ids not asked about', async () => {
    const { refresher, apply } = setup({
      reply: async () => [
        { id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' },
        { id: 'OPS-9', status: 'Done', statusType: 'completed' },
      ],
    })
    await refresher.refreshNow()
    expect(apply).toHaveBeenCalledWith(
      ['SAMPLE-5001', 'SAMPLE-5002'],
      [
        { id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' },
        { id: 'OPS-9', status: 'Done', statusType: 'completed' },
      ],
      1_000,
    )
  })

  it('a reply naming only ids it was not asked about still stamps the ids asked, and nothing changed calls no onChange', async () => {
    const { refresher, apply, onChange } = setup({ changed: false, reply: async () => [{ id: 'OPS-9', status: 'Done', statusType: 'completed' }] })
    expect(await refresher.refreshNow()).toBe(false)
    expect(apply).toHaveBeenCalledWith(['SAMPLE-5001', 'SAMPLE-5002'], [{ id: 'OPS-9', status: 'Done', statusType: 'completed' }], 1_000)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('takes the state time when the lookup starts, not when it answers', async () => {
    let clock = 1_000
    let release!: (t: Tickets) => void
    const { hk } = fakeHousekeeper(() => new Promise<Tickets>((r) => (release = r)))
    const apply = vi.fn((_asked: string[], _states: unknown, _at: number) => true)
    const refresher = new TicketRefresher(() => hk, vi.fn(), { openTickets: () => lookups(['SAMPLE-5001']), apply, now: () => clock })
    const pending = refresher.refreshNow()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    clock = 9_000
    release([{ id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' }])
    await pending
    expect(apply).toHaveBeenCalledWith(['SAMPLE-5001'], [{ id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' }], 1_000)
  })

  it('resolves the housekeeper once its slot comes: turned off while queued, it runs nothing', async () => {
    let on = true
    let openSlot!: () => void
    const slot = new Promise<void>((r) => (openSlot = r))
    const limit = async <T,>(fn: () => Promise<T>): Promise<T> => (await slot, fn())
    const { hk, run } = fakeHousekeeper(async () => [])
    const apply = vi.fn(() => true)
    const refresher = new TicketRefresher(() => (on ? hk : null), vi.fn(), { openTickets: () => lookups(['SAMPLE-5001']), apply, limit })
    const pending = refresher.refreshNow()
    on = false
    openSlot()
    expect(await pending).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  })

  it('disposed while queued for its slot, it runs nothing', async () => {
    let openSlot!: () => void
    const slot = new Promise<void>((r) => (openSlot = r))
    const limit = async <T,>(fn: () => Promise<T>): Promise<T> => (await slot, fn())
    const { hk, run } = fakeHousekeeper(async () => [])
    const refresher = new TicketRefresher(() => hk, vi.fn(), { openTickets: () => lookups(['SAMPLE-5001']), apply: vi.fn(() => true), limit })
    const pending = refresher.refreshNow()
    refresher.dispose()
    openSlot()
    expect(await pending).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('a rejected lookup logs and applies no state, but still stamps the ids asked so the rotation moves on', async () => {
    for (const reason of ['housekeeping tickets: timed out after 60s', 'housekeeping tickets: no Linear lookup ran (no get_issue or list_issues call returned)']) {
      const { refresher, apply, onChange, log } = setup({
        changed: false,
        reply: async () => {
          throw new Error(reason)
        },
      })
      expect(await refresher.refreshNow(), reason).toBe(false)
      expect(apply, reason).toHaveBeenCalledTimes(1)
      expect(apply, reason).toHaveBeenCalledWith(['SAMPLE-5001', 'SAMPLE-5002'], [], 1_000)
      expect(onChange, reason).not.toHaveBeenCalled()
      expect(log, reason).toHaveBeenCalledTimes(1)
      expect(log.mock.calls[0]![0], reason).toMatch(/ticket.*refresh.*failed/i)
      expect(log.mock.calls[0]![0], reason).toContain(reason)
    }
  })

  it('without Claude installed (ConnectorsUnavailableError) nothing is logged, applied or stamped', async () => {
    const { refresher, apply, onChange, log } = setup({
      reply: async () => {
        throw new ConnectorsUnavailableError('tickets')
      },
    })
    expect(await refresher.refreshNow()).toBe(false)
    expect(apply).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('a rejected lookup rotates to the next ids in the real store order', async () => {
    // A store stand-in that orders as openTicketIds does: never stamped first, then the oldest stamp.
    const stamped = new Map<string, number>()
    const all = ['SAMPLE-5001', 'SAMPLE-5002', 'SAMPLE-5003']
    const openIds = (limit: number) =>
      [...all].sort((a, b) => (stamped.get(a) ?? -1) - (stamped.get(b) ?? -1)).slice(0, limit)
    const asked: string[][] = []
    let clock = 1_000
    const { hk } = fakeHousekeeper(async () => {
      throw new Error('housekeeping tickets: no Linear lookup ran')
    })
    const apply = (ids: string[], _states: unknown, at: number) => {
      asked.push(ids)
      for (const id of ids) stamped.set(id, at)
      return false
    }
    const refresher = new TicketRefresher(() => hk, vi.fn(), { openTickets: (l) => lookups(openIds(Math.min(l, 2))), apply, log: vi.fn(), now: () => clock })
    await refresher.refreshNow()
    clock = 2_000
    await refresher.refreshNow()
    expect(asked).toEqual([
      ['SAMPLE-5001', 'SAMPLE-5002'],
      ['SAMPLE-5003', 'SAMPLE-5001'],
    ])
  })

  it('is single-flight: a call while one runs gets that one', async () => {
    let release!: (t: Tickets) => void
    const { refresher, run } = setup({ reply: () => new Promise<Tickets>((r) => (release = r)) })
    const a = refresher.refreshNow()
    const b = refresher.refreshNow()
    expect(b).toBe(a)
    release([{ id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' }])
    expect(await a).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    // Once settled, the next call runs again.
    const c = refresher.refreshNow()
    expect(c).not.toBe(a)
    release([])
    await c
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('shares model-call slots through limit when given', async () => {
    let slots = 0
    const limit = <T,>(fn: () => Promise<T>): Promise<T> => (slots++, fn())
    const { hk, run } = fakeHousekeeper(async () => [])
    const refresher = new TicketRefresher(() => hk, vi.fn(), { openTickets: () => lookups(['SAMPLE-5001']), apply: vi.fn(() => false), limit })
    await refresher.refreshNow()
    expect(slots).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('start refreshes after one interval, not at once, and every interval after; stop ends it', async () => {
    let tick: (() => void) | undefined
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout
    const setIntervalFn = vi.fn((fn: () => void, ms: number) => {
      expect(ms).toBe(TICKET_REFRESH_MS)
      tick = fn
      return timer
    })
    const clearIntervalFn = vi.fn()
    const { hk, run } = fakeHousekeeper(async () => [])
    const refresher = new TicketRefresher(() => hk, vi.fn(), {
      openTickets: () => lookups(['SAMPLE-5001']),
      apply: vi.fn(() => false),
      setInterval: setIntervalFn,
      clearInterval: clearIntervalFn,
    })
    refresher.start()
    refresher.start()
    expect(setIntervalFn).toHaveBeenCalledTimes(1)
    expect(TICKET_REFRESH_MS).toBe(600_000)
    expect(run).not.toHaveBeenCalled()
    tick!()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    refresher.stop()
    expect(clearIntervalFn).toHaveBeenCalledWith(timer)
  })

  it('a tick whose store write throws logs instead of rejecting', async () => {
    let tick: (() => void) | undefined
    const log = vi.fn()
    const { hk } = fakeHousekeeper(async () => [{ id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' }])
    const refresher = new TicketRefresher(() => hk, vi.fn(), {
      openTickets: () => lookups(['SAMPLE-5001']),
      apply: () => {
        throw new Error('database is locked')
      },
      log,
      setInterval: (fn) => ((tick = fn), { unref() {} } as unknown as NodeJS.Timeout),
      clearInterval: () => {},
    })
    refresher.start()
    tick!()
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/database is locked/)))
  })

  it('dispose stops the interval, disposes the housekeepers it used, and later refreshes call nothing', async () => {
    const { refresher, run, dispose } = setup({ reply: async () => [] })
    await refresher.refreshNow()
    refresher.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(await refresher.refreshNow()).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a lookup that lands after dispose applies nothing', async () => {
    let release!: (t: Tickets) => void
    const { refresher, apply, onChange } = setup({ reply: () => new Promise<Tickets>((r) => (release = r)) })
    const pending = refresher.refreshNow()
    refresher.dispose()
    release([{ id: 'SAMPLE-5001', status: 'Done', statusType: 'completed' }])
    expect(await pending).toBe(false)
    expect(apply).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })
})
