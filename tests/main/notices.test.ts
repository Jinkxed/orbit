// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { HELD_NOTICES, type NativeNotice, nativeNotices, type NoticeDeps, NoticeOutcome, SHOW_WAIT_MS } from '../../src/main/notices'

/** A listener as the fake calls it: every event gets Electron's event object and, for `failed`, the error. */
type Listener = (event: unknown, error: string) => void

/**
 * Native notifications that record what each was made with, and let a test click, close or show one. Each shows when
 * asked, fails with `refusal` as macOS reports it, or, when `refusal` is null, hears nothing back (macOS is asking).
 */
function fakeNotices(over: Partial<NoticeDeps> = {}, refusal?: string | null) {
  const made: { options: { title: string; subtitle: string; body: string }; fire(event: 'click' | 'close' | 'show'): void }[] = []
  const deps: NoticeDeps = {
    supported: () => true,
    create: (options) => {
      const listeners = new Map<string, Listener>()
      made.push({ options, fire: (event) => listeners.get(event)?.({}, '') })
      function on(event: 'show' | 'click' | 'close', listener: () => void): unknown
      function on(event: 'failed', listener: (event: unknown, error: string) => void): unknown
      function on(event: string, listener: Listener): unknown {
        return listeners.set(event, listener)
      }
      const n: NativeNotice = {
        on,
        show: () => {
          if (refusal === undefined) listeners.get('show')?.({}, '')
          else if (refusal !== null) listeners.get('failed')?.({}, refusal)
        },
      }
      return n
    },
    open: vi.fn(),
    ...over,
  }
  return { made, deps, show: nativeNotices(deps) }
}

const NOTICE = { title: 'Build finished', body: 'All tests pass.', session: 'Fix the build', link: 'orbit://session/claude/abc' }

describe('session notifications', () => {
  it('shows the notice with the session as its subtitle, settled once macOS shows it', async () => {
    const { made, show } = fakeNotices()
    expect(await show(NOTICE)).toBe(NoticeOutcome.Shown)
    expect(made.map((m) => m.options)).toEqual([{ title: 'Build finished', subtitle: 'Fix the build', body: 'All tests pass.' }])
  })

  it('a click opens the session it is from', async () => {
    const { made, deps, show } = fakeNotices()
    await show(NOTICE)
    made[0]!.fire('click')
    expect(deps.open).toHaveBeenCalledWith('orbit://session/claude/abc')
  })

  it('a click still opens its session after many more notifications than are held', async () => {
    const { made, deps, show } = fakeNotices()
    for (let i = 0; i <= HELD_NOTICES; i++) await show({ ...NOTICE, link: `orbit://session/claude/s${i}` })
    made.at(-1)!.fire('click')
    expect(deps.open).toHaveBeenCalledWith(`orbit://session/claude/s${HELD_NOTICES}`)
  })

  it('one macOS refuses rejects with why and where the user turns Orbit\'s notifications on', async () => {
    const { show } = fakeNotices({}, 'UNErrorDomain error 1')
    await expect(show(NOTICE)).rejects.toThrow('macOS did not show the notification (UNErrorDomain error 1)')
    await expect(show(NOTICE)).rejects.toThrow('System Settings > Notifications > Orbit')
  })

  it('answers Waiting when macOS says nothing (asking the user to allow notifications), and a later click still opens the session', async () => {
    vi.useFakeTimers()
    try {
      const { made, deps, show } = fakeNotices({}, null)
      const outcome = show(NOTICE)
      await vi.advanceTimersByTimeAsync(SHOW_WAIT_MS)
      expect(await outcome).toBe(NoticeOutcome.Waiting)
      made[0]!.fire('show')
      made[0]!.fire('click')
      expect(deps.open).toHaveBeenCalledWith('orbit://session/claude/abc')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses with why where this Mac shows no notifications, making none', async () => {
    const { made, show } = fakeNotices({ supported: () => false })
    await expect(show(NOTICE)).rejects.toThrow('does not show notifications')
    expect(made).toEqual([])
  })
})
