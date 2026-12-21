import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useSettingsChoice } from '../../src/renderer/state/useSettingsChoice'
import type { OrbitBridge } from '../../src/shared/types'
import { deferred } from '../deferred'
import { memorySettings } from './helpers'

const KEY = 'ui.layout'

const read = async (settings: OrbitBridge['settings']) => (await settings.get(KEY)) ?? 'a'

describe('useSettingsChoice', () => {
  it('a re-read after a failed pick does not undo a newer pick made while it was in flight', async () => {
    const settings = memorySettings({ [KEY]: 'a' })
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    await waitFor(() => expect(result.current.value).toBe('a'))
    // Pick b fails; its re-read of the store is held open.
    let reread: (v: string | null) => void = () => {}
    settings.get.mockImplementationOnce(() => new Promise((resolve) => (reread = resolve)))
    settings.set.mockRejectedValueOnce(new Error('disk full'))
    await act(async () => result.current.write('b', [[KEY, 'b']]))
    expect(result.current.error).toBe('Not saved: disk full')
    // Chad picks c while the re-read is out; its write is still in flight when the re-read answers with the old 'a'.
    let landed: () => void = () => {}
    settings.set.mockImplementationOnce(() => new Promise<void>((resolve) => (landed = () => resolve())))
    act(() => result.current.write('c', [[KEY, 'c']]))
    await act(async () => reread('a'))
    expect(result.current.value).toBe('c')
    await act(async () => landed())
  })

  it('keeps saving until every write in a pick settles, even after one fails', async () => {
    const settings = memorySettings({ [KEY]: 'a' })
    const other = deferred<void>()
    settings.set.mockRejectedValueOnce(new Error('disk full')).mockReturnValueOnce(other.promise)
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    await act(async () => result.current.write('b', [[KEY, 'b'], ['ui.topLabels', 'b']]))
    expect(result.current.saving).toBe(true)
    await act(async () => other.resolve())
    expect(result.current.saving).toBe(false)
    expect(result.current.error).toBe('Not saved: disk full')
  })

  it('a stale failure is not reported once a newer pick has saved', async () => {
    const settings = memorySettings({ [KEY]: 'a' })
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    await waitFor(() => expect(settings.get).toHaveBeenCalled())
    let fail: (e: Error) => void = () => {}
    settings.set.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    act(() => result.current.write('b', [[KEY, 'b']]))
    await act(async () => result.current.write('c', [[KEY, 'c']]))
    await act(async () => fail(new Error('disk full')))
    expect(result.current.error).toBeNull()
    expect(result.current.value).toBe('c')
  })

  it('a failed pick made before the stored value arrived shows the stored value', async () => {
    const settings = memorySettings({ [KEY]: 'c' })
    let answer: (v: string | null) => void = () => {}
    settings.get.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    settings.set.mockRejectedValueOnce(new Error('disk full'))
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    act(() => result.current.write('b', [[KEY, 'b']]))
    await act(async () => answer('c'))
    await waitFor(() => expect(result.current.value).toBe('c'))
    expect(result.current.error).toBe('Not saved: disk full')
  })

  it('a failed first read keeps the initial choice and says it could not read; the next pick clears it', async () => {
    const settings = memorySettings({ [KEY]: 'c' })
    settings.get.mockRejectedValueOnce(new Error('locked'))
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    await waitFor(() => expect(result.current.error).toBe('Could not read: locked'))
    expect(result.current.value).toBe('a')
    expect(result.current.loaded).toBe(false)
    await act(async () => result.current.write('b', [[KEY, 'b']]))
    expect(result.current.error).toBeNull()
    expect(result.current.value).toBe('b')
  })

  it('a first read that fails after an early pick is not reported', async () => {
    const settings = memorySettings({ [KEY]: 'c' })
    let fail: (e: Error) => void = () => {}
    settings.get.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    const { result } = renderHook(() => useSettingsChoice(settings, 'a', read))
    await act(async () => result.current.write('b', [[KEY, 'b']]))
    await act(async () => fail(new Error('locked')))
    expect(result.current.error).toBeNull()
    expect(result.current.value).toBe('b')
  })
})
