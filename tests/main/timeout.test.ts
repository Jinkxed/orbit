import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitAtMost } from '../../src/main/timeout'

describe('waitAtMost', () => {
  afterEach(() => vi.useRealTimers())

  it('is true when the promise settles in time, either way, and false once the time passes', async () => {
    expect(await waitAtMost(Promise.resolve('done'), 1_000)).toBe(true)
    expect(await waitAtMost(Promise.reject(new Error('refused')), 1_000)).toBe(true)
    vi.useFakeTimers()
    const waited = waitAtMost(new Promise(() => {}), 1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await waited).toBe(false)
  })

  it('clears its timer once the promise settles', async () => {
    vi.useFakeTimers()
    expect(await waitAtMost(Promise.resolve(), 1_000)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
