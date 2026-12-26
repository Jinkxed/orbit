import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliProvider } from '../../../src/shared/types'
import type { ParsedUsage } from '../../../src/main/usage/parse'
import { adoptableEnv } from '../../../src/main/shell'
import { TURN_REFRESH_DELAY_MS, USAGE_REFRESH_MS, createUsageService, readsUsage, type UsageService } from '../../../src/main/usage/service'

const weekly = (percentUsed: number): ParsedUsage => {
  const w = { label: 'Weekly', kind: 'weekly' as const, percentUsed, resetsAt: '2026-12-08T16:00:00.000Z' }
  return { state: 'ok', headline: w, windows: [w] }
}

const NOW = Date.parse('2026-12-03T17:00:00.000Z')

/** A fetcher whose answers are queued percents (or errors), counting its calls. */
function fetcher(...answers: (number | Error)[]) {
  let i = 0
  const fn = vi.fn(async (): Promise<ParsedUsage> => {
    const a = answers[Math.min(i++, answers.length - 1)]
    if (a instanceof Error) throw a
    return weekly(a ?? 0)
  })
  return fn
}

/** A fetcher that answers only when released, to hold a fetch in flight. */
function heldFetcher() {
  let release: (u: ParsedUsage) => void = () => {}
  const fn = vi.fn((_signal?: AbortSignal) => new Promise<ParsedUsage>((r) => (release = r)))
  return { fn, release: (u: ParsedUsage) => release(u) }
}

let service: UsageService | null = null

function make(
  overrides: {
    visible?: CliProvider[]
    claude?: () => Promise<ParsedUsage>
    codex?: () => Promise<ParsedUsage>
    gemini?: () => Promise<ParsedUsage>
    copilot?: () => Promise<ParsedUsage>
    active?: () => boolean
    now?: () => number
    /** Whether the service is started, as the app starts it (the default); it begins stopped. */
    started?: boolean
  } = {},
) {
  const fetchers = {
    claude: overrides.claude ?? fetcher(10),
    codex: overrides.codex ?? fetcher(20),
    gemini: overrides.gemini ?? fetcher(30),
    copilot: overrides.copilot ?? fetcher(40),
  }
  // Nothing is visible while it starts, so start's own first read reads nothing and each test's reads are its own.
  let visible: CliProvider[] = []
  const onChange = vi.fn()
  service = createUsageService({ visible: () => visible, fetchers, onChange, active: overrides.active, now: overrides.now ?? (() => NOW) })
  if (overrides.started ?? true) service.start()
  visible = overrides.visible ?? ['claude', 'codex', 'gemini']
  return { service, fetchers, onChange, setVisible: (v: CliProvider[]) => (visible = v) }
}

/** Lets settled fetches land. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  service?.stop()
  service = null
  vi.useRealTimers()
})

describe('createUsageService', () => {
  it('joins Copilot quota checks and defers a burst of turns while hidden, clearing stale balances on sign-out', async () => {
    let active = true
    const copilot = fetcher(92, new Error('Account changed'))
    const { service, setVisible } = make({ visible: ['copilot'], copilot, active: () => active })
    await Promise.all([service.refresh(), service.refresh(['copilot'])])
    expect(copilot).toHaveBeenCalledTimes(1)
    expect(service.snapshot().copilot?.headline?.percentUsed).toBe(92)
    active = false
    service.turnEnded('copilot')
    service.turnEnded('copilot')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    expect(copilot).toHaveBeenCalledTimes(1)
    active = true
    service.resume()
    await flush()
    expect(copilot).toHaveBeenCalledTimes(2)
    expect(service.snapshot().copilot).toMatchObject({ state: 'error', headline: null })
    setVisible([])
    await service.visibilityChanged()
    expect(service.snapshot()).toEqual({})
    expect(copilot).toHaveBeenCalledTimes(2)
  })

  it('fetches every visible provider and stamps who and when', async () => {
    const { service } = make()
    const snap = await service.refresh()
    expect(Object.keys(snap)).toEqual(['claude', 'codex', 'gemini'])
    expect(snap.claude).toMatchObject({ provider: 'claude', state: 'ok', checkedAt: '2026-12-03T17:00:00.000Z' })
    expect(snap.codex!.headline!.percentUsed).toBe(20)
    expect(service.snapshot()).toEqual(snap)
  })

  it('never fetches a provider that is not visible, and drops its last reading', async () => {
    const t = make({ visible: ['claude', 'gemini'] })
    const snap = await t.service.refresh()
    expect(t.fetchers.codex).not.toHaveBeenCalled()
    expect(snap.codex).toBeUndefined()

    t.setVisible(['claude'])
    const later = await t.service.refresh()
    expect(t.fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(Object.keys(later)).toEqual(['claude'])
    expect(t.service.snapshot().gemini).toBeUndefined()
  })

  it('refreshes only the providers asked for, among the visible ones', async () => {
    const t = make({ visible: ['claude', 'codex'] })
    await t.service.refresh(['codex', 'gemini'])
    expect(t.fetchers.codex).toHaveBeenCalledTimes(1)
    expect(t.fetchers.claude).not.toHaveBeenCalled()
    expect(t.fetchers.gemini).not.toHaveBeenCalled()
  })

  it('keeps the last good reading when a later read fails, with the failure attached, and clears it on the next success', async () => {
    let now = NOW
    const t = make({ visible: ['claude'], claude: fetcher(10, new Error('Claude Code did not answer within 30 seconds.'), 12), now: () => now })
    await t.service.refresh()
    now += 60_000
    const failedSnap = await t.service.refresh()
    expect(failedSnap.claude).toEqual({
      provider: 'claude',
      state: 'ok',
      error: 'Claude Code did not answer within 30 seconds.',
      headline: weekly(10).headline,
      windows: weekly(10).windows,
      checkedAt: '2026-12-03T17:00:00.000Z',
    })
    expect(t.onChange).toHaveBeenCalledTimes(2)
    now += 60_000
    const next = (await t.service.refresh()).claude!
    expect(next.error).toBeUndefined()
    expect(next).toMatchObject({ state: 'ok', headline: { percentUsed: 12 }, checkedAt: '2026-12-03T17:02:00.000Z' })
  })

  it('keeps the error state for a provider with no good reading yet', async () => {
    const t = make({ visible: ['codex'], codex: fetcher(new Error('first'), new Error('second')) })
    await t.service.refresh()
    const snap = await t.service.refresh()
    expect(snap.codex).toMatchObject({ state: 'error', reason: 'second', headline: null, windows: [] })
    expect(snap.codex!.error).toBeUndefined()
  })

  it('turns a failing fetcher into an error with its message and leaves the others ok', async () => {
    const t = make({ codex: fetcher(new Error('codex is not signed in.')) })
    const snap = await t.service.refresh()
    expect(snap.codex).toEqual({
      provider: 'codex',
      state: 'error',
      reason: 'codex is not signed in.',
      headline: null,
      windows: [],
      checkedAt: '2026-12-03T17:00:00.000Z',
    })
    expect(snap.claude!.state).toBe('ok')
    expect(snap.gemini!.state).toBe('ok')
  })

  it('runs one fetch per provider at a time: a second refresh joins the one in flight', async () => {
    const held = heldFetcher()
    const t = make({ claude: held.fn })
    const first = t.service.refresh(['claude'])
    const second = t.service.refresh(['claude'])
    expect(held.fn).toHaveBeenCalledTimes(1)
    held.release(weekly(55))
    const [a, b] = await Promise.all([first, second])
    expect(a.claude!.headline!.percentUsed).toBe(55)
    expect(b.claude!.headline!.percentUsed).toBe(55)
    const third = t.service.refresh(['claude'])
    expect(held.fn).toHaveBeenCalledTimes(2)
    held.release(weekly(56))
    expect((await third).claude!.headline!.percentUsed).toBe(56)
  })

  it('calls onChange once per changed snapshot and not when nothing changed', async () => {
    const t = make({ claude: fetcher(10, 10, 11) })
    await t.service.refresh(['claude'])
    expect(t.onChange).toHaveBeenCalledTimes(1)
    await t.service.refresh(['claude'])
    expect(t.onChange).toHaveBeenCalledTimes(1)
    await t.service.refresh(['claude'])
    expect(t.onChange).toHaveBeenCalledTimes(2)
  })

  it('calls onChange once per refresh when only the checked times moved, so "Checked" stays current', async () => {
    let now = NOW
    const t = make({ now: () => now })
    await t.service.refresh()
    expect(t.onChange).toHaveBeenCalledTimes(1)
    now += 3 * 3_600_000
    const snap = await t.service.refresh()
    expect(t.onChange).toHaveBeenCalledTimes(2)
    expect(snap.claude!.checkedAt).toBe('2026-12-03T20:00:00.000Z')
  })

  it('calls onChange when a provider that went hidden is dropped', async () => {
    const t = make()
    await t.service.refresh()
    const calls = t.onChange.mock.calls.length
    t.setVisible(['claude', 'codex'])
    await t.service.refresh()
    expect(t.onChange.mock.calls.length).toBe(calls + 1)
  })

  it('refreshes 30 s after the first turn ended, coalescing the turns that end meanwhile into that refresh', async () => {
    const t = make()
    t.service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(10_000)
    t.service.turnEnded('codex')
    await vi.advanceTimersByTimeAsync(10_000)
    t.service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS - 20_000 - 1)
    expect(t.fetchers.claude).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(TURN_REFRESH_DELAY_MS).toBe(30_000)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
    expect(t.fetchers.codex).toHaveBeenCalledTimes(1)
    expect(t.fetchers.gemini).not.toHaveBeenCalled()
  })

  it('keeps refreshing every 30 s while turns keep ending, never starved by later turns', async () => {
    const start = Date.now()
    const reads: number[] = []
    const t = make({
      visible: ['claude'],
      claude: async () => {
        reads.push(Date.now() - start)
        return weekly(10)
      },
    })
    for (let elapsed = 0; elapsed < 120_000; elapsed += 10_000) {
      t.service.turnEnded('claude')
      await vi.advanceTimersByTimeAsync(10_000)
    }
    await flush()
    expect(reads).toEqual([30_000, 60_000, 90_000, 120_000])
  })

  it("refreshes only the providers whose turns ended when it is told which", async () => {
    const t = make()
    t.service.turnEnded('codex')
    t.service.turnEnded('gemini')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    await flush()
    expect(t.fetchers.claude).not.toHaveBeenCalled()
    expect(t.fetchers.codex).toHaveBeenCalledTimes(1)
    expect(t.fetchers.gemini).toHaveBeenCalledTimes(1)
  })

  it('refreshes at start and every 5 minutes until stopped', async () => {
    const t = make()
    t.service.start()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
    expect(USAGE_REFRESH_MS).toBe(300_000)
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(3)
    t.service.stop()
    t.service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS * 2)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(3)
  })

  it('coalesces hidden turns per provider on show, including a timer armed before hide', async () => {
    let active = true
    const { service, fetchers } = make({ active: () => active, now: Date.now })
    service.turnEnded('claude')
    active = false
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    service.turnEnded('gemini')
    service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS * 2)
    service.resume()
    for (const read of Object.values(fetchers)) expect(read).not.toHaveBeenCalled()
    active = true
    service.resume()
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(fetchers.codex).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    service.resume()
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
  })

  it('keeps the visible post-turn delay across a periodic read', async () => {
    const { service, fetchers } = make({ now: Date.now })
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS - 1000)
    service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
  })

  it('a full catch-up also serves a turn that ended just before show', async () => {
    let active = false
    const { service, fetchers, onChange } = make({ active: () => active, now: Date.now, visible: ['claude', 'codex', 'gemini', 'copilot'] })
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS)
    service.turnEnded('claude')
    active = true
    service.resume()
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    for (const read of Object.values(fetchers)) expect(read).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('skips the periodic read while Orbit is out of view, and catches up when it comes back', async () => {
    let active = true
    const t = make({ active: () => active, now: () => Date.now() })
    t.service.start()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
    active = false
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS * 3)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
    active = true
    t.service.resume()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(2)
    expect(t.fetchers.gemini).toHaveBeenCalledTimes(2)
    // Just read: coming back again soon reads nothing more.
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS / 2)
    t.service.resume()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(2)
  })

  it('begins stopped: before start it reads nothing and takes no push, whatever asks', async () => {
    const t = make({ started: false })
    expect(await t.service.refresh()).toEqual({})
    expect(await t.service.visibilityChanged()).toEqual({})
    t.service.apply('codex', weekly(70))
    t.service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    for (const f of Object.values(t.fetchers)) expect(f).not.toHaveBeenCalled()
    expect(t.onChange).not.toHaveBeenCalled()
    expect(t.service.snapshot()).toEqual({})
    t.service.start()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
  })

  it('resume does nothing before start or after stop', async () => {
    const t = make({ now: () => Date.now(), started: false })
    t.service.resume()
    await flush()
    expect(t.fetchers.claude).not.toHaveBeenCalled()
    t.service.start()
    t.service.stop()
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS * 2)
    t.service.resume()
    await flush()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
  })

  it('on a visibility change reads only the providers that just became visible, and drops hidden ones with one change call', async () => {
    const t = make({ visible: ['claude', 'codex'] })
    await t.service.refresh()
    expect(t.onChange).toHaveBeenCalledTimes(1)

    t.setVisible(['claude', 'gemini'])
    const snap = await t.service.visibilityChanged()
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
    expect(t.fetchers.codex).toHaveBeenCalledTimes(1)
    expect(t.fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(Object.keys(snap)).toEqual(['claude', 'gemini'])
    // One for codex dropped, one for gemini read.
    expect(t.onChange).toHaveBeenCalledTimes(3)

    t.setVisible(['claude'])
    await t.service.visibilityChanged()
    expect(t.onChange).toHaveBeenCalledTimes(4)
    expect(t.fetchers.claude).toHaveBeenCalledTimes(1)
  })

  it('stop aborts the reads in flight, and a later start reads with a fresh signal', async () => {
    const held = heldFetcher()
    const t = make({ claude: held.fn, visible: ['claude'] })
    t.service.start()
    const signal = held.fn.mock.calls[0]![0] as AbortSignal
    expect(signal.aborted).toBe(false)
    t.service.stop()
    expect(signal.aborted).toBe(true)
    // Started again before the aborted read settled: it reads afresh rather than joining that read.
    t.service.start()
    expect(held.fn).toHaveBeenCalledTimes(2)
    expect((held.fn.mock.calls[1]![0] as AbortSignal).aborted).toBe(false)
    held.release(weekly(40))
    await flush()
    expect(t.service.snapshot().claude!.headline!.percentUsed).toBe(40)
  })

  it('reads nothing once stopped, whatever asks: a refresh, a visibility change or a turn ending', async () => {
    const t = make()
    t.service.stop()
    expect(await t.service.refresh()).toEqual({})
    expect(await t.service.visibilityChanged()).toEqual({})
    t.service.turnEnded('claude')
    await vi.advanceTimersByTimeAsync(TURN_REFRESH_DELAY_MS)
    for (const f of Object.values(t.fetchers)) expect(f).not.toHaveBeenCalled()
    expect(t.onChange).not.toHaveBeenCalled()
  })

  it('stop settles once the reads in flight have settled (their CLIs stopped and cleaned up), and at once with none', async () => {
    const held = heldFetcher()
    const t = make({ claude: held.fn, visible: ['claude'] })
    t.service.start()
    let settled = false
    const stopping = t.service.stop().then(() => (settled = true))
    await flush()
    expect(settled).toBe(false)
    held.release(weekly(40))
    await stopping
    expect(settled).toBe(true)
    await expect(t.service.stop()).resolves.toBeUndefined()
  })

  it('does not report a fetch that lands after stop', async () => {
    const held = heldFetcher()
    const t = make({ claude: held.fn, visible: ['claude'] })
    t.service.start()
    t.service.stop()
    held.release(weekly(40))
    await flush()
    expect(t.onChange).not.toHaveBeenCalled()
  })

  it('applies a live reading at once, once per change, and ignores it for a hidden provider', async () => {
    const t = make({ visible: ['codex'] })
    t.service.apply('codex', weekly(70))
    expect(t.service.snapshot().codex).toMatchObject({ provider: 'codex', state: 'ok', headline: { percentUsed: 70 } })
    expect(t.onChange).toHaveBeenCalledTimes(1)
    t.service.apply('codex', weekly(70))
    expect(t.onChange).toHaveBeenCalledTimes(1)
    t.service.apply('claude', weekly(5))
    expect(t.service.snapshot().claude).toBeUndefined()
    expect(t.onChange).toHaveBeenCalledTimes(1)
  })

  it('hides a provider from the snapshot as soon as it is hidden, before the next refresh', async () => {
    const t = make()
    await t.service.refresh()
    t.setVisible(['claude'])
    expect(Object.keys(t.service.snapshot())).toEqual(['claude'])
  })
})

describe('readsUsage', () => {
  it('reads usage unless this is smoke or ORBIT_USAGE is 0', () => {
    expect(readsUsage({}, false)).toBe(true)
    expect(readsUsage({ ORBIT_USAGE: '1' }, false)).toBe(true)
    expect(readsUsage({}, true)).toBe(false)
    expect(readsUsage({ ORBIT_USAGE: '0' }, false)).toBe(false)
  })

  it("decides on the environment as it is at the start, so a shell profile's ORBIT_USAGE=0 adopted after launch counts", () => {
    // A Finder launch: launchd's environment, then the terminal's adopted over it before the start.
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    expect(readsUsage(env, false)).toBe(true)
    Object.assign(env, adoptableEnv({ PATH: '/usr/local/bin:/usr/bin:/bin', ORBIT_USAGE: '0' }, env))
    expect(readsUsage(env, false)).toBe(false)
  })
})
