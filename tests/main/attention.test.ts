import { describe, expect, it, vi } from 'vitest'
import { NeedsYouNotices, needsYouNotice, updateNotices } from '../../src/main/attention'
import type { NeedsYouItem } from '../../src/main/menuBar/menuBar'
import type { SessionNotice, ShowNotice } from '../../src/main/notices'
import type { UpdateState } from '../../src/shared/types'

/** When the Orbit under test started. */
const STARTED = 1_000_000

/** A Needs you card, keyed and linked by what it opens and active since Orbit started, unless `over` says otherwise. */
const card = (opens: string, over: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  card: opens,
  title: `Session ${opens}`,
  opens,
  link: `orbit://session/claude/${opens.replace(':', '-')}`,
  since: STARTED + 1_000,
  ...over,
})

function needsYou(
  over: { focused?: boolean; viewing?: (item: NeedsYouItem) => boolean; keep?: (n: SessionNotice) => void; show?: ShowNotice; unsupported?: boolean } = {},
) {
  const kept: SessionNotice[] = []
  const shown: SessionNotice[] = []
  const log = vi.fn<(message: string) => void>()
  const bounce = vi.fn<() => void>()
  let focused = over.focused ?? false
  const show: ShowNotice =
    over.show ??
    (async (n) => {
      shown.push(n)
      return 'shown'
    })
  const notices = new NeedsYouNotices({
    keep: over.keep ?? ((n) => void kept.push(n)),
    ...(over.unsupported ? {} : { show }),
    focused: () => focused,
    viewing: over.viewing ?? (() => false),
    bounce,
    log,
    startedAt: STARTED,
  })
  return { notices, kept, shown, log, bounce, focus: (on: boolean) => (focused = on) }
}

describe('needsYouNotice', () => {
  it('says Needs you, why it waits as the board labels it, and the session it is', () => {
    expect(needsYouNotice(card('run:r1', { title: 'Fix the login bug', reason: 'approval' }), 'orbit://session/claude/x')).toEqual({
      title: 'Needs you',
      body: 'Approval',
      session: 'Fix the login bug',
      link: 'orbit://session/claude/x',
      needsYou: true,
    })
    expect(needsYouNotice(card('run:r1'), 'l').body).toBe('')
  })
})

describe('NeedsYouNotices', () => {
  it('a card that waited from before Orbit started is never told; one entering since is listed and shown, with its link', () => {
    const { notices, kept, shown } = needsYou()
    notices.seen([card('run:old', { since: STARTED - 1 })])
    notices.seen([card('run:old', { since: STARTED - 1 }), card('outside:b', { reason: 'question' })])
    const told = { title: 'Needs you', body: 'Question', session: 'Session outside:b', link: 'orbit://session/claude/outside-b', needsYou: true }
    expect(kept).toEqual([told])
    expect(shown).toEqual([told])
  })

  it('tells a card once while it stays, and again each time it comes back', () => {
    const { notices, kept } = needsYou()
    notices.seen([])
    notices.seen([card('run:a')])
    notices.seen([card('run:a')])
    notices.seen([card('run:a')])
    expect(kept).toHaveLength(1)
    notices.seen([])
    notices.seen([card('run:a')])
    expect(kept.map((n) => n.session)).toEqual(['Session run:a', 'Session run:a'])
  })

  it("shows it on the desktop and bounces the Dock icon while Orbit's window is not in front", () => {
    const { notices, kept, shown, bounce } = needsYou()
    notices.seen([])
    notices.seen([card('run:a')])
    expect(kept).toHaveLength(1)
    expect(shown.map((n) => n.session)).toEqual(['Session run:a'])
    expect(bounce).toHaveBeenCalledTimes(1)
  })

  it("while Orbit's window is in front, shows it (no bounce) unless that very session's thread is open", () => {
    const open = new Set(['run:a'])
    const { notices, kept, shown, bounce } = needsYou({ focused: true, viewing: (item) => open.has(item.opens) })
    notices.seen([])
    notices.seen([card('run:a')])
    expect(kept).toHaveLength(1)
    expect(shown).toEqual([])
    notices.seen([card('run:a'), card('run:b')])
    expect(shown.map((n) => n.session)).toEqual(['Session run:b'])
    open.clear()
    notices.seen([card('run:a'), card('run:b'), card('outside:c')])
    expect(shown.map((n) => n.session)).toEqual(['Session run:b', 'Session outside:c'])
    expect(bounce).not.toHaveBeenCalled()
  })

  it('a thread open in Orbit holds nothing back while Orbit is not in front', () => {
    const { notices, shown, bounce } = needsYou({ focused: false, viewing: () => true })
    notices.seen([card('run:a')])
    expect(shown.map((n) => n.session)).toEqual(['Session run:a'])
    expect(bounce).toHaveBeenCalledTimes(1)
  })

  it('a check of the thread on screen that fails is logged, and the notice still shows', () => {
    const { notices, shown, log } = needsYou({
      focused: true,
      viewing: () => {
        throw new Error('database is locked')
      },
    })
    notices.seen([card('run:a'), card('run:b')])
    expect(shown.map((n) => n.session)).toEqual(['Session run:a', 'Session run:b'])
    expect(log).toHaveBeenCalledWith('[orbit] could not tell whether a Needs you session is on screen: database is locked')
  })

  it('lists it where this Mac shows no notifications from Orbit', () => {
    const { notices, kept } = needsYou({ unsupported: true })
    notices.seen([])
    notices.seen([card('run:a')])
    expect(kept).toHaveLength(1)
  })

  it('a group whose waiting member changes stays the same card, and is not told again', () => {
    const { notices, kept } = needsYou()
    notices.seen([])
    notices.seen([card('outside:a', { card: 'group:g' })])
    notices.seen([card('outside:b', { card: 'group:g' })])
    expect(kept.map((n) => n.session)).toEqual(['Session outside:a'])
  })

  it('a card grouped or ungrouped, or a run given its provider session, keeps its session and is not told again', () => {
    const { notices, kept } = needsYou()
    notices.seen([card('outside:a')])
    notices.seen([card('outside:a', { card: 'group:g' })])
    notices.seen([card('outside:a')])
    notices.seen([card('run:r', { card: 'run:r' })])
    notices.seen([card('run:r', { card: 'claude:ref' })])
    expect(kept.map((n) => n.session)).toEqual(['Session outside:a', 'Session run:r'])
  })

  it('a card with no link yet is told once it has one, not before', () => {
    const { notices, kept, shown } = needsYou()
    notices.seen([card('run:fresh', { link: null, card: 'group:g' })])
    notices.seen([card('run:fresh', { link: null, card: 'group:g' })])
    expect(kept).toEqual([])
    notices.seen([card('run:fresh', { card: 'group:g' })])
    expect(kept.map((n) => n.session)).toEqual(['Session run:fresh'])
    expect(shown).toHaveLength(1)
  })

  it('a failure to list it is logged and it still shows; a refusal to show it is logged, never thrown', async () => {
    const listFails = needsYou({
      keep: () => {
        throw new Error('database is locked')
      },
    })
    listFails.notices.seen([])
    listFails.notices.seen([card('run:a')])
    expect(listFails.shown).toHaveLength(1)
    expect(listFails.log).toHaveBeenCalledWith(expect.stringContaining('database is locked'))

    const refused = needsYou({ show: () => Promise.reject(new Error('Notifications from Orbit may be off')) })
    refused.notices.seen([])
    refused.notices.seen([card('run:a')])
    expect(refused.kept).toHaveLength(1)
    await vi.waitFor(() => expect(refused.log).toHaveBeenCalledWith(expect.stringContaining('may be off')))
  })
})

describe('updateNotices', () => {
  const state = (ready: string | null): UpdateState => ({ ready, downloading: null, failed: null })

  function updates(focused = false) {
    let kept: string | null = null
    const show = vi.fn<ShowNotice>(async () => 'shown')
    const log = vi.fn<(message: string) => void>()
    const changed = updateNotices({ show, focused: () => focused, log, shown: () => kept, markShown: (v) => void (kept = v) })
    return { changed, show, log, kept: () => kept }
  }

  it('shows a downloaded update once per version, opening Orbit (no session link), and nothing while none is ready', () => {
    const { changed, show, kept } = updates()
    changed(state(null))
    expect(show).not.toHaveBeenCalled()
    changed(state('0.2.0'))
    changed(state('0.2.0'))
    expect(show).toHaveBeenCalledExactlyOnceWith({ title: 'Orbit 0.2.0 is ready to install', body: 'Restart Orbit to install it.', session: '', link: '' })
    expect(kept()).toBe('0.2.0')
    changed(state('0.2.1'))
    expect(show).toHaveBeenCalledTimes(2)
  })

  it("notes it shown without showing it while Orbit's window is in front, so it is not shown later", () => {
    const { changed, show, kept } = updates(true)
    changed(state('0.2.0'))
    expect(show).not.toHaveBeenCalled()
    expect(kept()).toBe('0.2.0')
  })

  it('a failure to note it shown is logged, never thrown into the updater, and shows nothing', () => {
    const show = vi.fn<ShowNotice>(async () => 'shown')
    const log = vi.fn<(message: string) => void>()
    const changed = updateNotices({
      show,
      focused: () => false,
      log,
      shown: () => {
        throw new Error('database is locked')
      },
      markShown: () => {},
    })
    expect(() => changed(state('0.2.0'))).not.toThrow()
    expect(show).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('database is locked'))
  })
})
