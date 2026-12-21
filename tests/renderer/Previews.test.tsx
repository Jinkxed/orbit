import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { Covered } from '../../src/renderer/state/covered'
import { Previews } from '../../src/renderer/thread/Previews'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('pauses behind another page or hidden window, scans on return and backs off only on empty reads', async () => {
  vi.useFakeTimers()
  const bridge = createFixtureBridge()
  const scan = vi.spyOn(bridge.sessions, 'previews').mockResolvedValue([])
  const view = (covered: boolean) => <Covered.Provider value={covered}>
    <Previews bridge={bridge} session={{ type: 'run', id: 'sample' }} />
  </Covered.Provider>
  const { rerender } = render(view(true))
  await advance(60_000)
  expect(scan).not.toHaveBeenCalled()
  rerender(view(false))
  expect(scan).toHaveBeenCalledTimes(1)
  await advance(60_000)
  // Empty scans after 3, 6, 12 and 24 seconds.
  expect(scan).toHaveBeenCalledTimes(5)
  scan.mockResolvedValue([{ address: '127.0.0.1:9090', pid: 7 }])
  fireEvent.keyDown(document, { key: 'Enter' })
  await advance(3000)
  expect(screen.getByText(/9090/)).toBeVisible()
  await advance(6000)
  expect(scan).toHaveBeenCalledTimes(8)
  rerender(view(true))
  await advance(30_000)
  expect(scan).toHaveBeenCalledTimes(8)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  fireEvent(document, new Event('visibilitychange'))
  rerender(view(false))
  await advance(30_000)
  expect(scan).toHaveBeenCalledTimes(8)
  visibility.mockReturnValue('visible')
  fireEvent(document, new Event('visibilitychange'))
  await advance(0)
  expect(scan).toHaveBeenCalledTimes(9)
})

it('honors activity while a slow empty check is in flight', async () => {
  vi.useFakeTimers()
  const bridge = createFixtureBridge()
  const pending = deferred<[]>()
  const scan = vi.spyOn(bridge.sessions, 'previews').mockResolvedValue([])
  render(<Previews bridge={bridge} session={{ type: 'run', id: 'sample' }} />)
  await advance(3000)
  scan.mockReturnValueOnce(pending.promise)
  await advance(6000)
  expect(scan).toHaveBeenCalledTimes(3)
  fireEvent.pointerDown(document)
  pending.resolve([])
  await advance(3000)
  expect(scan).toHaveBeenCalledTimes(4)
})
