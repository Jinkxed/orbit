import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useAction } from '../../src/renderer/state/useAction'

describe('useAction', () => {
  it('runs one action at a time, is busy until it settles, and keeps a rejection message until the next run', async () => {
    const { result } = renderHook(() => useAction())
    let release!: () => void
    let first!: Promise<boolean>
    let second!: Promise<boolean>
    act(() => {
      first = result.current.run(() => new Promise<void>((r) => (release = r)))
      // Same frame, before any re-render: refused, never started.
      second = result.current.run(() => Promise.reject(new Error('must not run')))
    })
    expect(result.current.busy).toBe(true)
    await act(async () => {
      release()
      expect(await first).toBe(true)
    })
    expect(await second).toBe(false)
    expect(result.current).toMatchObject({ busy: false, error: null })

    await act(async () => {
      expect(await result.current.run(() => Promise.reject(new Error('pipe closed')))).toBe(false)
    })
    expect(result.current).toMatchObject({ busy: false, error: 'pipe closed' })
    await act(async () => {
      await result.current.run(async () => {})
    })
    expect(result.current.error).toBeNull()
  })
})
