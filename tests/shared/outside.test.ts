import { describe, expect, it } from 'vitest'
import { formatElapsed, jobNames, knownNames } from '../../src/shared/jobs'
import { continueBlock, familyOf, familyOpens, homeRelative, managedReviewsUnder, OUTSIDE_QUIET_MS, outsideLine, PREVIOUS_MS, RECENT_MS, sessionFamilies, sessionPlacement, sideSessionsUnder } from '../../src/shared/outside'
import { BACKGROUND_STALE_AFTER_MS, liveBackgroundJobs, OUTSIDE_STALE_AFTER_MS } from '../../src/shared/status'
import type { OutsideRow, Run, RunOutside } from '../../src/shared/types'
import { fakeJobs } from '../fakeJobs'

describe('outsideLine', () => {
  it('keeps plain text, on one line', () => {
    expect(outsideLine('  Draft the  summary\n\nfor the board  ')).toBe('Draft the summary for the board')
  })

  it('reads a slash-command echo as the command and its arguments', () => {
    expect(
      outsideLine('<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>'),
    ).toBe('/review PR 12')
    expect(outsideLine('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>')).toBe('/clear')
    expect(outsideLine('<command-name>compact</command-name>')).toBe('/compact')
  })

  it('keeps text after the echo and leaves markup it does not know as written', () => {
    expect(outsideLine('<command-name>/plan</command-name>\nthen the rest')).toBe('/plan then the rest')
    expect(outsideLine('Fix <div> rendering in <command-name>')).toBe('Fix <div> rendering in <command-name>')
  })

  it('falls back to the command message when no command name is given', () => {
    expect(outsideLine('<command-message>init is running…</command-message>')).toBe('init is running…')
  })
})

describe('homeRelative', () => {
  it('shows folders under home with ~ and leaves the rest', () => {
    expect(homeRelative('/Users/placeholder', '/Users/placeholder')).toBe('~')
    expect(homeRelative('/Users/placeholder/a/b', '/Users/placeholder')).toBe('~/a/b')
    expect(homeRelative('/Users/placeholder/a/b', '/Users/placeholder/')).toBe('~/a/b')
    expect(homeRelative('/Users/placeholderx/a', '/Users/placeholder')).toBe('/Users/placeholderx/a')
    expect(homeRelative('/opt/app', '/Users/placeholder')).toBe('/opt/app')
    expect(homeRelative('/opt/app', '')).toBe('/opt/app')
  })
})

describe('continueBlock', () => {
  const NOW = Date.parse('2026-11-26T12:00:00Z')
  const outside = (over: Partial<RunOutside> = {}): Pick<Run, 'origin' | 'outside'> => ({
    origin: 'external',
    outside: { startedIn: 'codex_app', driven: false, lastTurn: 'completed', recordActivityAt: new Date(NOW - 10 * 60_000).toISOString(), sessionStartedAt: null, processRunning: null, jobs: [], ...over },
  })

  it('names why a continue must wait with a reason code and its copy', () => {
    expect(continueBlock(outside({ lastTurn: 'in_progress' }), NOW)).toEqual({ reason: 'working', message: 'Still working in the Codex app' })
    expect(continueBlock(outside({ recordActivityAt: new Date(NOW - OUTSIDE_QUIET_MS + 1000).toISOString() }), NOW)).toEqual({
      reason: 'recent',
      message: 'Active in the last 2 minutes',
    })
    expect(continueBlock(outside({ lastTurn: null }), NOW)).toEqual({ reason: 'unreadable', message: "Orbit cannot read this session's record" })
    expect(continueBlock(outside({ recordActivityAt: null }), NOW)).toMatchObject({ reason: 'unreadable' })
  })

  it('a turn in progress blocks while it may run; once its process is known gone, the quiet check decides', () => {
    expect(continueBlock(outside({ lastTurn: 'in_progress', processRunning: true }), NOW)).toMatchObject({ reason: 'working' })
    // Silent with no process signal: it reads stopped, yet still blocks in case it runs.
    expect(continueBlock(outside({ lastTurn: 'in_progress', recordActivityAt: new Date(NOW - OUTSIDE_STALE_AFTER_MS).toISOString() }), NOW)).toEqual({
      reason: 'working',
      message: 'Its last turn never finished in the Codex app',
    })
    // Its process is gone: the turn never finishes, so it does not block as working; the quiet check still applies.
    expect(continueBlock(outside({ lastTurn: 'in_progress', processRunning: false }), NOW)).toBeNull()
    expect(continueBlock(outside({ lastTurn: 'in_progress', processRunning: false, recordActivityAt: new Date(NOW - 1000).toISOString() }), NOW)).toMatchObject({ reason: 'recent' })
  })

  it('a finished turn with background jobs still running blocks as working, until 6 h without a write', () => {
    expect(continueBlock(outside({ startedIn: 'terminal', jobs: fakeJobs(2) }), NOW)).toEqual({ reason: 'working', message: 'Working in background in a terminal' })
    expect(continueBlock(outside({ jobs: fakeJobs(1), recordActivityAt: new Date(NOW - BACKGROUND_STALE_AFTER_MS).toISOString() }), NOW)).toBeNull()
    expect(continueBlock(outside({ jobs: [] }), NOW)).toBeNull()
  })

  it('lets a quiet session, a driven one and an Orbit run continue', () => {
    expect(continueBlock(outside(), NOW)).toBeNull()
    expect(continueBlock(outside({ driven: true, lastTurn: 'in_progress' }), NOW)).toBeNull()
    const orbitRun: Pick<Run, 'origin' | 'outside'> = { origin: 'orbit', outside: null }
    expect(continueBlock(orbitRun, NOW)).toBeNull()
  })
})

describe('sessionPlacement', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const at = (msAgo: number) => new Date(NOW - msAgo).toISOString()
  const row = (over: Partial<OutsideRow>): OutsideRow => ({
    id: 's1',
    kind: 'outside',
    provider: 'claude',
    title: null,
    sync: null,
    firstMessage: 'Placeholder ask',
    folder: null,
    extraFolders: [],
    lastActivityAt: at(60_000),
    lastTurn: 'completed',
    recordActivityAt: at(60_000),
    opensIn: 'claude',
    resumeCommand: null,
    processRunning: null,
    needsYou: false,
    seenAt: null,
    markedDoneAt: null,
    parentId: null,
    cardKey: 'claude:s1',
    ...over,
  })

  const col = (r: OutsideRow) => sessionPlacement(r, NOW)?.column ?? null

  it('keeps a live managed request visible until resolved even on a finished card', () => {
    const done = row({ markedDoneAt: at(0) })
    expect(sessionPlacement({ ...done, managedReview: true }, NOW)).toMatchObject({ column: 'needs_you', reason: 'approval', done: true })
    expect(col(done)).toBe('previous')
  })

  it('a turn in progress is Working only while live, never quiet: its process decides, else its record written lately', () => {
    expect(sessionPlacement(row({ lastTurn: 'in_progress' }), NOW)).toEqual({ column: 'working', unseen: false, done: false, background: 0 })
    // No process signal (Codex): silent past the window, it stopped.
    expect(col(row({ lastTurn: 'in_progress', recordActivityAt: at(OUTSIDE_STALE_AFTER_MS) }))).toBe('recent')
    // Its process runs: Working through a long silent command.
    expect(col(row({ lastTurn: 'in_progress', processRunning: true, recordActivityAt: at(3 * OUTSIDE_STALE_AFTER_MS) }))).toBe('working')
    // Its process is gone: stopped, however recent its last write.
    expect(col(row({ lastTurn: 'in_progress', processRunning: false, recordActivityAt: at(0) }))).toBe('recent')
    expect(col(row({ lastTurn: 'in_progress', processRunning: true, recordActivityAt: at(RECENT_MS) }))).toBe('previous')
  })

  it('finished work is Recent for a day, Previous for 30 days, then off the board', () => {
    expect(col(row({}))).toBe('recent')
    expect(col(row({ recordActivityAt: at(RECENT_MS + 1) }))).toBe('previous')
    expect(col(row({ recordActivityAt: at(PREVIOUS_MS), lastActivityAt: at(PREVIOUS_MS) }))).toBeNull()
  })

  it("the dot's one conversation is never finished with: idle, it stays in Recent however old, and a done mark does not move it", () => {
    const dot = (over: Partial<OutsideRow>) => row({ provider: 'dot', cardKey: 'dot:room', opensIn: null, ...over })
    const old = PREVIOUS_MS + 86_400_000
    expect(col(dot({ recordActivityAt: at(RECENT_MS + 1), lastActivityAt: at(RECENT_MS + 1) }))).toBe('recent')
    // Past the board's 30 days, unkept, it is still on the board, in Recent.
    expect(col(dot({ recordActivityAt: at(old), lastActivityAt: at(old) }))).toBe('recent')
    expect(sessionPlacement(dot({ markedDoneAt: at(0) }), NOW)).toEqual({ column: 'recent', unseen: true, done: false, background: 0 })
    // Its unread answers (no seenAt) mark it at any age; once seen they do not.
    expect(sessionPlacement(dot({ recordActivityAt: at(old), lastActivityAt: at(old) }), NOW)?.unseen).toBe(true)
    expect(sessionPlacement(dot({ seenAt: at(0) }), NOW)?.unseen).toBe(false)
    // Its other statuses still place it.
    expect(col(dot({ lastTurn: 'in_progress', processRunning: true }))).toBe('working')
    expect(col(dot({ needsYou: true }))).toBe('needs_you')
    // What it waits on Chad for does not age away, unlike another session's; a quiet turn of its still leaves Working.
    expect(col(dot({ needsYou: true, recordActivityAt: at(old), lastActivityAt: at(old) }))).toBe('needs_you')
    expect(col(row({ needsYou: true, recordActivityAt: at(RECENT_MS + 1), lastActivityAt: at(RECENT_MS + 1) }))).toBe('previous')
    expect(col(dot({ lastTurn: 'in_progress', processRunning: true, recordActivityAt: at(RECENT_MS + 1), lastActivityAt: at(RECENT_MS + 1) }))).toBe('recent')
    // Another provider's session the same age is gone.
    expect(col(row({ recordActivityAt: at(old), lastActivityAt: at(old) }))).toBeNull()
  })

  it('looking at a session never moves it: unseen output is a marker, not a column', () => {
    expect(sessionPlacement(row({}), NOW)).toMatchObject({ column: 'recent', unseen: true })
    expect(sessionPlacement(row({ seenAt: at(30_000) }), NOW)).toMatchObject({ column: 'recent', unseen: false })
    // Looked at before it finished: the new output is still unseen.
    expect(sessionPlacement(row({ seenAt: at(120_000) }), NOW)).toMatchObject({ column: 'recent', unseen: true })
  })

  it('a session marked done is previous work until it is active again', () => {
    expect(sessionPlacement(row({ markedDoneAt: at(0) }), NOW)).toEqual({ column: 'previous', unseen: false, done: true, background: 0 })
    // Marked done while still running: Chad is finished with it, so it moves too.
    expect(col(row({ lastTurn: 'in_progress', markedDoneAt: at(0) }))).toBe('previous')
    // Active after it was marked done (resumed in its app): back where its activity puts it.
    expect(sessionPlacement(row({ markedDoneAt: at(120_000) }), NOW)).toMatchObject({ column: 'recent', done: false })
  })

  it('a record not read yet goes by its listed activity', () => {
    expect(col(row({ lastTurn: null, recordActivityAt: null, lastActivityAt: at(5_000) }))).toBe('recent')
  })

  it('a session waiting on Chad is Needs you, until a day of quiet says it was left', () => {
    expect(col(row({ lastTurn: 'in_progress', needsYou: true }))).toBe('needs_you')
    expect(col(row({ lastTurn: 'in_progress', needsYou: true, recordActivityAt: at(RECENT_MS) }))).toBe('previous')
  })

  it('carries why it waits only while in Needs you, and only when a reason is known', () => {
    expect(sessionPlacement(row({ needsYou: true, waitingReason: 'question' }), NOW)).toEqual({
      column: 'needs_you', unseen: false, done: false, background: 0, reason: 'question',
    })
    // Claude desktop's own waiting flag names no reason: Needs you without one.
    expect(sessionPlacement(row({ needsYou: true }), NOW)).not.toHaveProperty('reason')
    // Left a day: no longer in Needs you, so no reason either.
    const left = sessionPlacement(row({ needsYou: true, waitingReason: 'text', lastActivityAt: at(RECENT_MS), recordActivityAt: at(RECENT_MS) }), NOW)
    expect(left?.column).toBe('previous')
    expect(left).not.toHaveProperty('reason')
  })

  it('a finished turn with background jobs still running is Working in background, until 6 h without a write', () => {
    expect(sessionPlacement(row({ jobs: fakeJobs(2) }), NOW)).toEqual({ column: 'working', unseen: false, done: false, background: 2 })
    // A turn in progress is plain Working, whatever runs beside it.
    expect(sessionPlacement(row({ lastTurn: 'in_progress', jobs: fakeJobs(1) }), NOW)).toEqual({ column: 'working', unseen: false, done: false, background: 0 })
    // Quiet past OUTSIDE_STALE_AFTER_MS but under 6 h: still in background (a long job writes nothing until it ends).
    expect(sessionPlacement(row({ jobs: fakeJobs(1), recordActivityAt: at(OUTSIDE_STALE_AFTER_MS * 4) }), NOW)).toMatchObject({ column: 'working', background: 1 })
    // 6 h without a write: the process is presumably gone, so the jobs no longer count.
    expect(sessionPlacement(row({ jobs: fakeJobs(1), recordActivityAt: at(BACKGROUND_STALE_AFTER_MS) }), NOW)).toMatchObject({ column: 'recent', unseen: true })
    expect(sessionPlacement(row({ jobs: fakeJobs(1), recordActivityAt: at(BACKGROUND_STALE_AFTER_MS) }), NOW)).toMatchObject({ background: 0 })
  })

  it('a session with a loop scheduled is Working in background and says it is looping, with the loop\'s prompt', () => {
    const loop = { id: '2ba80af3', kind: 'loop' as const, name: 'say LOOP-TICK', startedAt: null, activity: null }
    expect(sessionPlacement(row({ jobs: [loop] }), NOW)).toEqual({ column: 'working', unseen: false, done: false, background: 1, jobs: ['Looping: say LOOP-TICK'] })
  })

  it('needs you wins over background jobs, and marked done wins over both', () => {
    expect(col(row({ jobs: fakeJobs(1), needsYou: true }))).toBe('needs_you')
    expect(sessionPlacement(row({ jobs: fakeJobs(1), markedDoneAt: at(0) }), NOW)).toMatchObject({ column: 'previous', done: true })
  })

})

describe('sessionFamilies', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const at = (msAgo: number) => new Date(NOW - msAgo).toISOString()
  const row = (id: string, over: Partial<OutsideRow> = {}): OutsideRow => ({
    id,
    kind: 'outside',
    provider: 'claude',
    title: id,
    sync: null,
    firstMessage: 'Placeholder ask',
    folder: null,
    extraFolders: [],
    lastActivityAt: at(60_000),
    lastTurn: 'completed',
    recordActivityAt: at(60_000),
    opensIn: 'claude',
    resumeCommand: null,
    processRunning: null,
    needsYou: false,
    seenAt: at(0),
    markedDoneAt: null,
    parentId: null,
    cardKey: `claude:${id}`,
    ...over,
  })
  const shape = (rows: OutsideRow[]) =>
    sessionFamilies(rows, NOW).map((f) => ({ id: f.row.id, column: f.placement.column, children: f.children.map((c) => c.row.id), waitingOn: f.waitingOn?.id ?? null }))

  it('a side session folds under its parent, and a grandchild under the top ancestor, newest child first', () => {
    const rows = [
      row('p'),
      row('c1', { parentId: 'p', lastActivityAt: at(120_000), recordActivityAt: at(120_000) }),
      row('c2', { parentId: 'p', lastActivityAt: at(30_000), recordActivityAt: at(30_000) }),
      row('g', { parentId: 'c1', lastActivityAt: at(90_000), recordActivityAt: at(90_000) }),
      row('solo'),
    ]
    expect(shape(rows)).toEqual([
      { id: 'p', column: 'recent', children: ['c2', 'g', 'c1'], waitingOn: null },
      { id: 'solo', column: 'recent', children: [], waitingOn: null },
    ])
  })

  it('familyOf finds the card a session sits on, from its top or from any side session', () => {
    const families = sessionFamilies([row('p'), row('c', { parentId: 'p' }), row('g', { parentId: 'c' }), row('solo')], NOW)
    expect(familyOf(families, 'g')?.row.id).toBe('p')
    expect(familyOf(families, 'p')?.children.map((c) => c.row.id).sort()).toEqual(['c', 'g'])
    expect(familyOf(families, 'solo')?.children).toEqual([])
    expect(familyOf(families, 'missing')).toBeNull()
  })

  it('sideSessionsUnder gives every side session for the top session, those under it for a side session', () => {
    const rows = [row('p'), row('c', { parentId: 'p' }), row('g', { parentId: 'c' }), row('d', { parentId: 'p' })]
    const family = familyOf(sessionFamilies(rows, NOW), 'p')!
    const under = (id: string) => sideSessionsUnder(family, id).map((r) => r.id).sort()
    expect(under('p')).toEqual(['c', 'd', 'g'])
    expect(under('c')).toEqual(['g'])
    expect(under('g')).toEqual([])
    expect(under('d')).toEqual([])
    // A session just started under the card, not listed in it yet, has none.
    expect(under('new')).toEqual([])
  })

  it('a child whose parent is not on the board, or not tracked, is its own card', () => {
    const quietParent = row('p', { lastActivityAt: at(PREVIOUS_MS), recordActivityAt: at(PREVIOUS_MS) })
    expect(shape([quietParent, row('c', { parentId: 'p' }), row('o', { parentId: 'missing' })])).toEqual([
      { id: 'c', column: 'recent', children: [], waitingOn: null },
      { id: 'o', column: 'recent', children: [], waitingOn: null },
    ])
  })

  it('brings live reviews to reopened parents through quiet ancestors and ignores other sessions', () => {
    const quiet = { lastActivityAt: at(PREVIOUS_MS), recordActivityAt: at(PREVIOUS_MS) }
    const child = row('c', { parentId: 'old', managedReview: true })
    const rows = [row('p', quiet), row('old', { parentId: 'p', ...quiet }), child,
      row('other', { managedReview: true }), row('loop', { managedReview: true, parentId: 'loop' })]
    expect(managedReviewsUnder(rows, 'p')).toEqual([child])
    expect(managedReviewsUnder(rows, 'c')).toEqual([])
  })

  it('a child off the board leaves the family', () => {
    expect(shape([row('p'), row('c', { parentId: 'p', lastActivityAt: at(PREVIOUS_MS), recordActivityAt: at(PREVIOUS_MS) })])).toEqual([
      { id: 'p', column: 'recent', children: [], waitingOn: null },
    ])
  })

  it('a child waiting on Chad lifts its family to Needs you and is named, even when the parent is marked done', () => {
    const rows = [row('p', { markedDoneAt: at(0) }), row('c', { parentId: 'p', needsYou: true }), row('w', { parentId: 'p', lastTurn: 'in_progress' })]
    const [family] = sessionFamilies(rows, NOW)
    expect(family).toMatchObject({ placement: { column: 'needs_you', done: false }, waitingOn: { id: 'c' } })
  })

  it("a family lifted to Needs you by a child takes that child's reason; the most explicit reason names, opens and labels the card", () => {
    const lifted = sessionFamilies([row('p', { lastTurn: 'in_progress' }), row('c', { parentId: 'p', needsYou: true, waitingReason: 'question' })], NOW)[0]!
    expect(lifted.placement).toMatchObject({ column: 'needs_you', reason: 'question' })
    expect(lifted.ownPlacement).not.toHaveProperty('reason')
    // The session asked in text; its side session holds an approval: the approval wins the chip and the click.
    const both = sessionFamilies([row('p', { needsYou: true, waitingReason: 'text' }), row('c', { parentId: 'p', needsYou: true, waitingReason: 'approval' })], NOW)[0]!
    expect(both.placement).toMatchObject({ column: 'needs_you', reason: 'approval' })
    expect(familyOpens(both).id).toBe('c')
    // Equally explicit: the session itself.
    const own = sessionFamilies([row('p', { needsYou: true, waitingReason: 'question' }), row('c', { parentId: 'p', needsYou: true, waitingReason: 'question' })], NOW)[0]!
    expect(own.waitingOn).toBeNull()
    expect(familyOpens(own).id).toBe('p')
    // Among side sessions: an older one holding an approval beats a newer one asked in text.
    const older = sessionFamilies(
      [
        row('p', { lastTurn: 'in_progress' }),
        row('new', { parentId: 'p', needsYou: true, waitingReason: 'text', lastActivityAt: at(1_000), recordActivityAt: at(1_000) }),
        row('old', { parentId: 'p', needsYou: true, waitingReason: 'approval' }),
      ],
      NOW,
    )[0]!
    expect(older.children.map((c) => c.row.id)).toEqual(['new', 'old'])
    expect(older.placement).toMatchObject({ column: 'needs_you', reason: 'approval' })
    expect(familyOpens(older).id).toBe('old')
    // Waiting by Claude desktop's flag alone comes after a known reason.
    const flag = sessionFamilies([row('p', { needsYou: true }), row('c', { parentId: 'p', needsYou: true, waitingReason: 'text' })], NOW)[0]!
    expect(flag).toMatchObject({ placement: { reason: 'text' }, waitingOn: { id: 'c' } })
    // A child waiting with no known reason lifts the family without one.
    expect(sessionFamilies([row('p'), row('c', { parentId: 'p', needsYou: true })], NOW)[0]!.placement).not.toHaveProperty('reason')
  })

  it('a working child lifts its family to Working; a stopped one does not', () => {
    const stopped = { lastTurn: 'in_progress' as const, processRunning: false }
    expect(sessionFamilies([row('p'), row('c', { parentId: 'p', ...stopped })], NOW)[0]!.placement.column).toBe('recent')
    expect(sessionFamilies([row('p'), row('c', { parentId: 'p', lastTurn: 'in_progress', processRunning: true })], NOW)[0]!.placement.column).toBe('working')
  })

  it('a family whose working members all run only in background is in background, with their jobs summed', () => {
    const bg = (n: number) => ({ jobs: fakeJobs(n) })
    expect(sessionFamilies([row('p', bg(1)), row('c', { parentId: 'p', ...bg(2) })], NOW)[0]!.placement).toEqual({
      column: 'working',
      unseen: false,
      done: false,
      background: 3,
    })
    // Names known travel with the count, every working member's.
    const named = (n: number, name: string) => ({ jobs: [{ id: name, kind: 'shell' as const, name, startedAt: null, activity: null }] })
    expect(sessionFamilies([row('p', named(1, 'suite')), row('c', { parentId: 'p', ...named(1, 'review') })], NOW)[0]!.placement).toMatchObject({
      background: 2,
      jobs: ['suite', 'review'],
    })
    // One member working a live turn: the family is plain Working.
    const live = sessionFamilies([row('p', bg(1)), row('c', { parentId: 'p', lastTurn: 'in_progress' })], NOW)[0]!
    expect(live.placement).toMatchObject({ column: 'working', background: 0 })
    expect(live.ownPlacement).toMatchObject({ column: 'working', background: 1 })
    // A child waiting on Chad still wins.
    expect(sessionFamilies([row('p', bg(1)), row('c', { parentId: 'p', needsYou: true })], NOW)[0]!.placement.column).toBe('needs_you')
  })

  it('a card stays in Recent · Idle until every session on it is marked done or ages out of Recent (Chad, 2026-12-08)', () => {
    const done = { markedDoneAt: at(300_000), lastActivityAt: at(600_000), recordActivityAt: at(600_000) }
    // The parent marked done, a side session not: the card stays in Recent, the parent's own done kept.
    const [family] = sessionFamilies([row('p', done), row('c', { parentId: 'p', seenAt: null })], NOW)
    expect(family).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'recent', done: false, unseen: true } })
    // The same with the parent pinned (its own done sits in Recent): the side session still holds the card, not done.
    const [pinned] = sessionFamilies([row('p', done), row('c', { parentId: 'p', seenAt: null })], NOW, (r) => r.id === 'p')
    expect(pinned).toMatchObject({ ownPlacement: { column: 'recent', done: true }, placement: { column: 'recent', done: false, unseen: true } })
    // Pinned with every session done: in Recent, done.
    const [pinnedAll] = sessionFamilies([row('p', done), row('c', { parentId: 'p', markedDoneAt: at(0) })], NOW, (r) => r.id === 'p')
    expect(pinnedAll).toMatchObject({ placement: { column: 'recent', done: true } })
    // However long before the mark the side sessions last worked: not done, still in Recent, they hold the card.
    const before = { lastActivityAt: at(400_000), recordActivityAt: at(400_000) }
    const [held] = sessionFamilies([row('p', done), row('c', { parentId: 'p', ...before, seenAt: at(0) }), row('g', { parentId: 'c', ...before, seenAt: at(0) })], NOW)
    expect(held).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'recent', done: false, unseen: false } })
    // Only the side sessions still in Recent count toward unseen; a done one is in Previous work.
    const [mixed] = sessionFamilies([row('p', done), row('c', { parentId: 'p', ...before, seenAt: at(0) }), row('o', { parentId: 'p', ...before, seenAt: null, markedDoneAt: at(100_000) })], NOW)
    expect(mixed).toMatchObject({ placement: { column: 'recent', unseen: false } })
    // Every session marked done: the card goes to Previous work, done.
    const [all] = sessionFamilies([row('p', done), row('c', { parentId: 'p', ...before, markedDoneAt: at(100_000) }), row('g', { parentId: 'c', ...before, markedDoneAt: at(100_000) })], NOW)
    expect(all).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'previous', done: true } })
    // A side session not marked done but quiet past Recent holds nothing: recency moved it out.
    const aged = { lastActivityAt: at(RECENT_MS + 1), recordActivityAt: at(RECENT_MS + 1) }
    const [old] = sessionFamilies([row('p', done), row('c', { parentId: 'p', ...aged })], NOW)
    expect(old).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'previous', done: true } })
    // A side session waiting on Chad or working still outranks the hold.
    const [waiting] = sessionFamilies([row('p', done), row('c', { parentId: 'p', needsYou: true })], NOW)
    expect(waiting).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'needs_you', done: false } })
    const [working] = sessionFamilies([row('p', done), row('c', { parentId: 'p', lastTurn: 'in_progress', processRunning: true })], NOW)
    expect(working).toMatchObject({ ownPlacement: { done: true }, placement: { column: 'working', done: false } })
    // The parent itself aged out of Recent (not done), a side session still there: the card stays in Recent.
    const [quietTop] = sessionFamilies([row('p', aged), row('c', { parentId: 'p', seenAt: at(0) })], NOW)
    expect(quietTop).toMatchObject({ ownPlacement: { column: 'previous', done: false }, placement: { column: 'recent', done: false } })
  })

  it('a parent waiting on Chad itself stays in Needs you without naming a child', () => {
    expect(shape([row('p', { needsYou: true }), row('c', { parentId: 'p', lastTurn: 'in_progress' })])).toEqual([
      { id: 'p', column: 'needs_you', children: ['c'], waitingOn: null },
    ])
  })

  it('a family sorts by its newest member, and a parent cycle never hangs', () => {
    const [family] = sessionFamilies([row('p'), row('c', { parentId: 'p', lastActivityAt: at(1_000), recordActivityAt: at(1_000) })], NOW)
    expect(family!.at).toBe(NOW - 1_000)
    expect(shape([row('a', { parentId: 'b' }), row('b', { parentId: 'a' })]).map((f) => f.id).sort()).toEqual(['a', 'b'])
  })
})

describe('liveBackgroundJobs', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z')
  const row = (over: Partial<OutsideRow>): OutsideRow => ({
    id: 's1',
    kind: 'outside',
    provider: 'claude',
    title: null,
    sync: null,
    firstMessage: 'Placeholder ask',
    folder: null,
    extraFolders: [],
    lastActivityAt: new Date(NOW - 60_000).toISOString(),
    lastTurn: 'completed',
    recordActivityAt: null,
    opensIn: 'claude',
    resumeCommand: null,
    processRunning: null,
    needsYou: false,
    seenAt: null,
    markedDoneAt: null,
    parentId: null,
    cardKey: 'claude:s1',
    ...over,
  })
  it("counts a session's jobs while its record or any agent was written within 6 h, the newest of them", () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString()
    const agent = (ms: number) => ({ id: 'a', kind: 'agent' as const, name: null, startedAt: null, activity: { tool: null, text: null, at: at(ms) } })
    expect(liveBackgroundJobs(fakeJobs(2), at(60_000), NOW)).toHaveLength(2)
    expect(liveBackgroundJobs(fakeJobs(2), at(BACKGROUND_STALE_AFTER_MS), NOW)).toEqual([])
    expect(liveBackgroundJobs([agent(60_000)], at(BACKGROUND_STALE_AFTER_MS * 2), NOW)).toHaveLength(1)
    expect(liveBackgroundJobs([agent(BACKGROUND_STALE_AFTER_MS)], null, NOW)).toEqual([])
    expect(liveBackgroundJobs([], at(0), NOW)).toEqual([])
    // A card placed by it: an agent writing keeps a session with an old record Working in background, named.
    expect(sessionPlacement(row({ jobs: [{ ...agent(60_000), name: 'Long review' }], recordActivityAt: at(BACKGROUND_STALE_AFTER_MS * 2), lastActivityAt: at(BACKGROUND_STALE_AFTER_MS * 2) }), NOW)).toMatchObject({
      column: 'working',
      background: 1,
      jobs: ['Long review'],
    })
  })
})

describe('knownNames', () => {
  it('names a loop as looping, with its prompt when known; other jobs by their name only', () => {
    expect(
      knownNames([
        { kind: 'loop', name: 'say LOOP-TICK' },
        { kind: 'loop', name: null },
        { kind: 'agent', name: 'Review' },
        { kind: 'shell', name: null },
      ]),
    ).toEqual(['Looping: say LOOP-TICK', 'Looping', 'Review'])
  })
})

describe('jobNames and formatElapsed', () => {
  it('names one job, or the count and every name; null with no name known', () => {
    expect(jobNames(1, ['Build approval box'])).toBe('Build approval box')
    expect(jobNames(2, ['Build approval box', 'codex review'])).toBe('2 jobs: Build approval box, codex review')
    // More jobs than names known: the count stays the true one.
    expect(jobNames(3, ['Build approval box'])).toBe('3 jobs: Build approval box')
    expect(jobNames(2, [])).toBeNull()
  })

  it('says how long a job has run, briefly; null without a start', () => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    const ago = (ms: number) => new Date(now - ms).toISOString()
    expect(formatElapsed(ago(40_000), now)).toBe('40s')
    expect(formatElapsed(ago(12 * 60_000 + 5_000), now)).toBe('12m')
    expect(formatElapsed(ago(65 * 60_000), now)).toBe('1h 5m')
    expect(formatElapsed(null, now)).toBeNull()
    expect(formatElapsed('not a time', now)).toBeNull()
  })

  it("with seconds, times a running turn to the second under an hour, then in hours and minutes", () => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    const ago = (ms: number) => new Date(now - ms).toISOString()
    expect(formatElapsed(ago(0), now, { seconds: true })).toBe('0s')
    expect(formatElapsed(ago(42_000), now, { seconds: true })).toBe('42s')
    expect(formatElapsed(ago(60_000), now, { seconds: true })).toBe('1m 0s')
    expect(formatElapsed(ago(72_000), now, { seconds: true })).toBe('1m 12s')
    expect(formatElapsed(ago(59 * 60_000 + 59_000), now, { seconds: true })).toBe('59m 59s')
    expect(formatElapsed(ago(64 * 60_000 + 30_000), now, { seconds: true })).toBe('1h 4m')
    // A start a skewed clock puts ahead of now reads as just begun.
    expect(formatElapsed(ago(-5_000), now, { seconds: true })).toBe('0s')
    expect(formatElapsed('not a time', now, { seconds: true })).toBeNull()
  })
})
