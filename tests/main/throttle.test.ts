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
