// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { keeperNotices } from '../../src/main/keeper/notify'
import { HELD_NOTICES, listedNotices, type NativeNotice, nativeNotices, SHOW_WAIT_MS } from '../../src/main/notices'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { setSetting } from '../../src/main/store/settings'

it('a detached notification reads the saved preference at delivery and uses the existing defaults when unset', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-notices-'))
  vi.stubEnv('ORBIT_HOME', root)
  const db = openDb(dbPath())
  try {
    const show = vi.fn()
    const log = vi.fn()
    const send = keeperNotices(log, show)
    const title = vi.fn(() => 'Finished')
    send('Orbit', title, 'notices.finished')
    send('Orbit', 'Question', 'notices.blocked')
    send('Orbit', 'Approval', 'notices.approval')
    expect(show.mock.calls).toEqual([['Orbit', 'Question'], ['Orbit', 'Approval']])

    expect(title).not.toHaveBeenCalled()
    setSetting(db, 'notices.approval', 'off')
    setSetting(db, 'notices.finished', 'on')
    send('Orbit', title, 'notices.finished')
    send('Orbit', 'Approval', 'notices.approval')
    expect(title).toHaveBeenCalledTimes(1)
    setSetting(db, 'notices.blocked', 'off')
    send('Orbit', 'Error', 'notices.blocked')
    expect(show.mock.calls).toEqual([['Orbit', 'Question'], ['Orbit', 'Approval'], ['Orbit', 'Finished']])
    expect(log).not.toHaveBeenCalled()
  } finally {
    db.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

/** A listener as the fake calls it: every event gets Electron's event object and, for `failed`, the error. */
type Listener = (event: unknown, error: string) => void

/**
 * Native notifications that record what each was made with, and let a test click, close or show one. On show() macOS
 * answers `reply`: 'show' shows it, 'silent' says nothing (it is asking the user), 'throw' throws, and any other text
 * refuses it with that error. `held` is the set nativeNotices keeps them in.
 */
function fakeNotices(reply = 'show') {
  const made: { options: { title: string; subtitle: string; body: string }; notice: NativeNotice; fire(event: 'click' | 'close' | 'show' | 'failed', error?: string): void }[] = []
  const held = new Set<NativeNotice>()
  const open = vi.fn()
  const show = nativeNotices(
    {
      create: (options) => {
        const listeners = new Map<string, Listener>()
        const fire = (event: string, error = '') => listeners.get(event)?.({}, error)
        const notice = {
          on: (event: string, listener: Listener) => listeners.set(event, listener),
          show: () => {
            if (reply === 'throw') throw new Error('native failure')
            if (reply === 'show') fire('show')
            else if (reply !== 'silent') fire('failed', reply)
          },
        } as NativeNotice
        made.push({ options, notice, fire })
        return notice
      },
      open,
    },
    held,
  )
  return { made, held, open, show }
}

const NOTICE = { title: 'Build finished', body: 'All tests pass.', session: 'Fix the build', link: 'orbit://session/claude/abc' }

describe('session notifications', () => {
  it('shows the notice with the session as its subtitle, settled once macOS shows it', async () => {
    const { made, show } = fakeNotices()
    expect(await show(NOTICE)).toBe('shown')
    expect(made.map((m) => m.options)).toEqual([{ title: 'Build finished', subtitle: 'Fix the build', body: 'All tests pass.' }])
  })

  it('a click opens the session it is from', async () => {
    const { made, open, show } = fakeNotices()
    await show(NOTICE)
    made[0]!.fire('click')
    expect(open).toHaveBeenCalledWith('orbit://session/claude/abc')
  })

  it('holds each notification for its click (Electron drops an unreferenced one\'s handler), the newest HELD_NOTICES at most', async () => {
    const { made, held, open, show } = fakeNotices()
    await show(NOTICE)
    expect(held.size).toBe(1)
    for (let i = 1; i <= HELD_NOTICES; i++) await show({ ...NOTICE, link: `orbit://session/claude/s${i}` })
    // One past the cap: the oldest is let go, every newer one is still held.
    expect([...held]).toEqual(made.slice(1).map((m) => m.notice))
    made.at(-1)!.fire('click')
    expect(open).toHaveBeenCalledWith(`orbit://session/claude/s${HELD_NOTICES}`)
  })

  it('lets a notification go once it is clicked, closed or refused', async () => {
    const shown = fakeNotices()
    await shown.show(NOTICE)
    await shown.show(NOTICE)
    shown.made[0]!.fire('click')
    shown.made[1]!.fire('close')
    expect(shown.held.size).toBe(0)
    const refused = fakeNotices('UNErrorDomain error 1')
    await expect(refused.show(NOTICE)).rejects.toThrow()
    expect(refused.held.size).toBe(0)
  })

  it('one macOS refuses rejects with why and where the user turns Orbit\'s notifications on', async () => {
    const { show } = fakeNotices('UNErrorDomain error 1')
    await expect(show(NOTICE)).rejects.toThrow('macOS did not show the notification (UNErrorDomain error 1)')
    await expect(show(NOTICE)).rejects.toThrow('System Settings > Notifications > Orbit')
  })

  it('answers waiting when macOS says nothing (asking the user to allow notifications), and a later click still opens the session', async () => {
    vi.useFakeTimers()
    try {
      const { made, open, show } = fakeNotices('silent')
      const outcome = show(NOTICE)
      await vi.advanceTimersByTimeAsync(SHOW_WAIT_MS)
      expect(await outcome).toBe('waiting')
      made[0]!.fire('show')
      made[0]!.fire('click')
      expect(open).toHaveBeenCalledWith('orbit://session/claude/abc')
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs a refusal that comes after the call answered waiting (the user chose Don\'t Allow), letting it go', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { made, held, show } = fakeNotices('silent')
      const outcome = show(NOTICE)
      await vi.advanceTimersByTimeAsync(SHOW_WAIT_MS)
      expect(await outcome).toBe('waiting')
      made[0]!.fire('failed', 'UNErrorDomain error 1')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('UNErrorDomain error 1'))
      expect(warn.mock.calls.flat().join(' ')).not.toContain(NOTICE.title)
      expect(held.size).toBe(0)
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('one whose show() throws rejects with why and is let go', async () => {
    const { held, show } = fakeNotices('throw')
    await expect(show(NOTICE)).rejects.toThrow('native failure')
    expect(held.size).toBe(0)
  })
})

describe('listedNotices', () => {
  it('lists each notice before showing it, and answers as the shower does', async () => {
    const order: string[] = []
    const show = listedNotices(
      (n) => order.push(`kept ${n.title}`),
      async (n) => (order.push(`shown ${n.title}`), 'shown'),
    )
    await expect(show(NOTICE)).resolves.toBe('shown')
    expect(order).toEqual([`kept ${NOTICE.title}`, `shown ${NOTICE.title}`])
  })

  it('a notice macOS refuses stays listed, and the refusal is passed on', async () => {
    const kept: string[] = []
    const show = listedNotices((n) => kept.push(n.title), () => Promise.reject(new Error('macOS did not show the notification.')))
    await expect(show(NOTICE)).rejects.toThrow(
      /^macOS did not show the notification\. It is listed in Orbit's notifications \(the bell\) all the same, so do not send it again\.$/,
    )
    expect(kept).toEqual([NOTICE.title])
  })

  it('a failure to list it is logged, and the notice still shows', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shown: string[] = []
    const show = listedNotices(
      () => {
        throw new Error('database is locked')
      },
      async (n) => (shown.push(n.title), 'shown'),
    )
    await expect(show(NOTICE)).resolves.toBe('shown')
    expect(shown).toEqual([NOTICE.title])
    expect(error).toHaveBeenCalledWith('[orbit] a notification could not be listed in the bell:', expect.objectContaining({ message: 'database is locked' }))
    error.mockRestore()
  })

  it('a notice neither listed nor shown passes the refusal on as it is, claiming no bell', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const show = listedNotices(
      () => {
        throw new Error('database is locked')
      },
      () => Promise.reject(new Error('macOS did not show the notification.')),
    )
    await expect(show(NOTICE)).rejects.toThrow(/^macOS did not show the notification\.$/)
    error.mockRestore()
  })

  it('where this Mac shows none, it still lists the notice and says Orbit cannot show it', async () => {
    const kept: string[] = []
    await expect(listedNotices((n) => kept.push(n.title))(NOTICE)).rejects.toThrow(
      "Orbit cannot show notifications in this launch. It is listed in Orbit's notifications (the bell) all the same",
    )
    expect(kept).toEqual([NOTICE.title])
  })
})
