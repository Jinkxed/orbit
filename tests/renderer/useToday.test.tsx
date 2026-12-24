import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToday } from '../../src/renderer/state/useToday'

const originalTz = process.env.TZ

beforeEach(() => {
  process.env.TZ = 'America/Los_Angeles'
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(Date.UTC(2026, 11, 1, 7, 58)) // 23:58 on Nov 30 in Los Angeles
})

afterEach(() => {
  vi.useRealTimers()
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

describe('useToday', () => {
  it('turns at each local midnight, rescheduling itself', () => {
    const { result } = renderHook(() => useToday())
    expect(result.current).toBe('2026-11-30')
    act(() => vi.advanceTimersByTime(60_000))
    expect(result.current).toBe('2026-11-30')
    act(() => vi.advanceTimersByTime(2 * 60_000))
    expect(result.current).toBe('2026-12-01')
    act(() => vi.advanceTimersByTime(24 * 60 * 60_000))
    expect(result.current).toBe('2026-12-02')
  })

  it('checks again when the window becomes visible, for a machine that slept past midnight', () => {
    const { result, unmount } = renderHook(() => useToday())
    // A sleeping machine's timers do not run: the clock jumps without the midnight timer firing.
    vi.setSystemTime(Date.UTC(2026, 11, 2, 16, 0))
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current).toBe('2026-12-02')
    visible.mockRestore()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a stalled midnight timer is caught by the 5-minute backstop, with no visibility event', () => {
    // The midnight timer stalls (as through a sleep): it is never scheduled, so only the backstop can turn the day.
    const stalled = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 0) as unknown as typeof setTimeout)
    try {
      const { result } = renderHook(() => useToday())
      act(() => vi.advanceTimersByTime(4 * 60_000)) // 00:02 local: the day turned but nothing has checked yet
      expect(result.current).toBe('2026-11-30')
      act(() => vi.advanceTimersByTime(60_000)) // 00:03: the first backstop check
      expect(result.current).toBe('2026-12-01')
    } finally {
      stalled.mockRestore()
    }
  })

  it('stops both timers while hidden and catches up once after midnight', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get')
    try {
      const { result, unmount } = renderHook(() => useToday())
      hidden.mockReturnValue(true)
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(vi.getTimerCount()).toBe(0)
      act(() => {
        vi.advanceTimersByTime(10 * 60_000)
        window.dispatchEvent(new Event('focus'))
      })
      expect(result.current).toBe('2026-11-30')
      hidden.mockReturnValue(false)
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(result.current).toBe('2026-12-01')
      expect(vi.getTimerCount()).toBe(2)
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      hidden.mockRestore()
    }
  })

  it('a window focus checks the day again', () => {
    const { result } = renderHook(() => useToday())
    vi.setSystemTime(Date.UTC(2026, 11, 1, 16, 0))
    expect(result.current).toBe('2026-11-30')
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(result.current).toBe('2026-12-01')
  })
})
