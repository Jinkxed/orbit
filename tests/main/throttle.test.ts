// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { throttle, throttleByKey } from '../../src/main/throttle'

describe('throttleByKey', () => {
  afterEach(() => vi.useRealTimers())

  it('collapses a burst per key into one trailing call, keys apart', () => {
    vi.useFakeTimers()
    const calls: string[] = []
    const send = throttleByKey((k) => calls.push(k), 75)
    send('a')
    send('a')
    send('b')
    send('a')
    expect(calls).toEqual([])
    vi.advanceTimersByTime(74)
    expect(calls).toEqual([])
    vi.advanceTimersByTime(1)
    expect(calls).toEqual(['a', 'b'])
    send('a')
    vi.advanceTimersByTime(75)
    expect(calls).toEqual(['a', 'b', 'a'])
  })
})

describe('throttle', () => {
  afterEach(() => vi.useRealTimers())

  it('collapses a burst into one trailing call, then accepts the next', () => {
    vi.useFakeTimers()
    let calls = 0
    const send = throttle(() => calls++, 75)
    send()
    send()
    send()
    vi.advanceTimersByTime(74)
    expect(calls).toBe(0)
    vi.advanceTimersByTime(1)
    expect(calls).toBe(1)
    send()
    vi.advanceTimersByTime(75)
    expect(calls).toBe(2)
  })
})

describe('throttle with a leading call', () => {
  afterEach(() => vi.useRealTimers())

  it('calls at once on the first call in a window, once more at its end for any calls during it, and stays throttled across a burst', () => {
    vi.useFakeTimers()
    let calls = 0
    const send = throttle(() => calls++, 75, { leading: true })
    send()
    expect(calls).toBe(1)
    send()
    send()
    vi.advanceTimersByTime(74)
    expect(calls).toBe(1)
    vi.advanceTimersByTime(1)
    expect(calls).toBe(2)
    // A call right after the trailing one waits out a new window.
    send()
    expect(calls).toBe(2)
    vi.advanceTimersByTime(75)
    expect(calls).toBe(3)
    // A quiet window ends with no trailing call; the next call fires at once again.
    vi.advanceTimersByTime(200)
    expect(calls).toBe(3)
    send()
    expect(calls).toBe(4)
    vi.advanceTimersByTime(200)
    expect(calls).toBe(4)
  })
})
