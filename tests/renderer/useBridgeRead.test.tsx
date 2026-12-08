import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBridgeRead } from '../../src/renderer/state/useBridgeRead'
import { WeekHoursProvider, useWeekHours } from '../../src/renderer/usage/useWeekHours'
import { SCHEDULE_KEY, type WeekHours } from '../../src/shared/schedule'
import { AGENT_PREFERRED_KEY, HIDDEN_KEY } from '../../src/shared/agents'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

/** A bridge's change channel the test drives by hand. */
function channel() {
  const listeners = new Set<(e: ChangeEvent) => void>()
  const onChange: OrbitBridge['onChange'] = (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  return { onChange, emit: (e: ChangeEvent) => act(() => listeners.forEach((fn) => fn(e))) }
}

const isUsage = (e: ChangeEvent) => e.kind === 'usage'

/** Shows what the hook holds, and keeps each value it rendered with in `seen`. */
function Probe({ hook, seen }: { hook: () => unknown; seen?: unknown[] }) {
  const value = hook()
  seen?.push(value)
  return <output aria-label="value">{JSON.stringify(value)}</output>
}
const shown = () => screen.getByRole('status', { name: 'value' }).textContent

const flush = () => act(async () => {})

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

afterEach(() => {
  vi.useRealTimers()
  // Back to jsdom's own (visible).
  delete (document as { hidden?: boolean }).hidden
})

describe('useBridgeRead', () => {
  it('reads at once and on each picked change; only the newest read lands, and a failed read keeps what showed', async () => {
    const { onChange, emit } = channel()
    const answers: { resolve: (v: number) => void; reject: (e: Error) => void }[] = []
    const read = vi.fn(() => new Promise<number>((resolve, reject) => answers.push({ resolve, reject })))
    render(<Probe hook={() => useBridgeRead(onChange, read, isUsage)} />)
    expect(shown()).toBe('null')
    emit({ kind: 'sessions' })
    expect(read).toHaveBeenCalledTimes(1)
    emit({ kind: 'usage' })
    expect(read).toHaveBeenCalledTimes(2)
    // The newer read answers first; the older one, answering late, is dropped.
    answers[1]!.resolve(2)
    await flush()
    answers[0]!.resolve(1)
    await flush()
    expect(shown()).toBe('2')
    emit({ kind: 'usage' })
    answers[2]!.reject(new Error('gone'))
    await flush()
    expect(shown()).toBe('2')
  })

  it('a read that answers the same as what shows keeps what shows, so nothing reading it changes', async () => {
    const { onChange, emit } = channel()
    const seen: unknown[] = []
    const read = vi.fn(async () => ({ a: 1 }))
    const same = (x: { a: number }, y: { a: number }) => x.a === y.a
    render(<Probe hook={() => useBridgeRead(onChange, read, isUsage, { same })} seen={seen} />)
    await flush()
    const first = seen.at(-1)
    expect(first).toEqual({ a: 1 })
    emit({ kind: 'usage' })
    await flush()
    expect(read).toHaveBeenCalledTimes(2)
    expect(seen.at(-1)).toBe(first)
  })

  it('reads on its interval while the window shows, pauses while hidden, and reads once on showing again', async () => {
    vi.useFakeTimers()
    const { onChange } = channel()
    const read = vi.fn(async () => 1)
    render(<Probe hook={() => useBridgeRead(onChange, read, isUsage, { intervalMs: 60_000 })} />)
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(read).toHaveBeenCalledTimes(2)
    act(() => setHidden(true))
    await act(async () => vi.advanceTimersByTime(5 * 60_000))
    expect(read).toHaveBeenCalledTimes(2)
    act(() => setHidden(false))
    expect(read).toHaveBeenCalledTimes(3)
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(read).toHaveBeenCalledTimes(4)
  })
})

describe('WeekHoursProvider', () => {
  const HOURS: WeekHours = { weekStart: 0, agentMs: 1, humanMs: 1, ratio: 1, previousRatio: null }

  it('reads the hours again on a usage or schedule change, not on a session change or another setting', async () => {
    const { onChange, emit } = channel()
    const get = vi.fn(async () => HOURS)
    render(
      <WeekHoursProvider bridge={{ hours: { get }, onChange }}>
        <Probe hook={useWeekHours} />
      </WeekHoursProvider>,
    )
    await flush()
    expect(shown()).toBe(JSON.stringify(HOURS))
    expect(get).toHaveBeenCalledTimes(1)
    emit({ kind: 'sessions' })
    emit({ kind: 'settings', key: 'ui.layout' })
    expect(get).toHaveBeenCalledTimes(1)
    emit({ kind: 'usage' })
    emit({ kind: 'settings', key: SCHEDULE_KEY })
    expect(get).toHaveBeenCalledTimes(3)
  })

  it('reads the hours again when the default agent or the hidden providers change, since the week follows the default agent', async () => {
    const { onChange, emit } = channel()
    const get = vi.fn(async () => HOURS)
    render(
      <WeekHoursProvider bridge={{ hours: { get }, onChange }}>
        <Probe hook={useWeekHours} />
      </WeekHoursProvider>,
    )
    await flush()
    emit({ kind: 'settings', key: AGENT_PREFERRED_KEY })
    emit({ kind: 'settings', key: HIDDEN_KEY })
    expect(get).toHaveBeenCalledTimes(3)
  })
})
