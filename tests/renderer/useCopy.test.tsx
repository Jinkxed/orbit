import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useCopy } from '../../src/renderer/state/useCopy'

describe('useCopy', () => {
  afterEach(() => vi.restoreAllMocks())

  it('says a copy went, and forgets it once the text to copy changes (a link since changed)', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { result, rerender } = renderHook(({ text }) => useCopy(text), { initialProps: { text: 'https://old.example.test/' } })
    expect(result.current.copied).toBeNull()
    act(() => result.current.copy())
    await waitFor(() => expect(result.current.copied).toBe('yes'))
    expect(writeText).toHaveBeenCalledWith('https://old.example.test/')
    rerender({ text: 'https://new.example.test/' })
    expect(result.current.copied).toBeNull()
  })

  it('says a copy failed', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) }, configurable: true })
    const { result } = renderHook(() => useCopy('x'))
    act(() => result.current.copy())
    await waitFor(() => expect(result.current.copied).toBe('failed'))
  })
})
