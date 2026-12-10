import { describe, expect, it } from 'vitest'
import {
  answerProblem,
  BRIEF_TEXT_CHARS,
  canReview,
  canTakeOver,
  itemLabel,
  itemNeedsYou,
  parseShiftDraft,
  PINNED_PATH_CHARS,
  SHIFT_NOTE_CHARS,
  shiftDraftProblem,
  shiftLinksOf,
  type ShiftDecision,
  type ShiftDraft,
  type ShiftItemPhase,
  type ShiftItemView,
  type ShiftLinkFacts,
  type ShiftView,
} from '../../src/shared/shifts'

// What every surface reads about a shift, from the window and from main alike: each draft rule, once (main's
// confirm applies the same function: dispatcher.process.test.ts), and the board's links, from a full view or from the
// counted facts main reads for them.

const NOW = 1_000_000

const draft = (over: Partial<ShiftDraft> = {}, brief: Partial<ShiftDraft['brief']> = {}): ShiftDraft => ({
  title: 'Exports',
  preset: 'away',
  timezone: 'UTC',
  startsAt: NOW,
  stopStartingAt: NOW + 3_600_000,
  keepAwake: false,
  sourceRunId: null,
  folder: '/repo',
  model: 'gpt-6.1-terra',
  effort: null,
  ...over,
  brief: { outcome: 'Fix the export rows', context: '', reserved: [], check: 'sh check.sh', pinned: [], ...brief },
})

describe('shiftDraftProblem', () => {
  it('takes a complete draft', () => {
    expect(shiftDraftProblem(draft(), NOW)).toBeNull()
  })

  it('needs a short title', () => {
    expect(shiftDraftProblem(draft({ title: '  ' }), NOW)).toBe('Add a title')
    expect(shiftDraftProblem(draft({ title: 'x'.repeat(201) }), NOW)).toBe('The title is too long')
    expect(shiftDraftProblem(draft({ title: 'x'.repeat(200) }), NOW)).toBeNull()
  })

  it('needs an outcome, and a brief within what Orbit takes', () => {
    expect(shiftDraftProblem(draft({}, { outcome: ' \n ' }), NOW)).toBe('Add the outcome: what done looks like')
    expect(shiftDraftProblem(draft({}, { outcome: 'x'.repeat(BRIEF_TEXT_CHARS + 1) }), NOW)).toBe('The brief is longer than Orbit takes')
    expect(shiftDraftProblem(draft({}, { context: 'x'.repeat(BRIEF_TEXT_CHARS + 1) }), NOW)).toBe('The brief is longer than Orbit takes')
    expect(shiftDraftProblem(draft({}, { outcome: 'x'.repeat(BRIEF_TEXT_CHARS), context: 'x'.repeat(BRIEF_TEXT_CHARS) }), NOW)).toBeNull()
  })

  it('takes the check as one command line, or none', () => {
    expect(shiftDraftProblem(draft({}, { check: 'npm test\nrm -rf /' }), NOW)).toBe('The check is one command line')
    expect(shiftDraftProblem(draft({}, { check: 'npm test\rrm -rf /' }), NOW)).toBe('The check is one command line')
    expect(shiftDraftProblem(draft({}, { check: 'x'.repeat(SHIFT_NOTE_CHARS + 1) }), NOW)).toBe('The check is one command line')
    expect(shiftDraftProblem(draft({}, { check: '' }), NOW)).toBeNull()
  })

  it('holds at most 20 reserved decisions, each a non-blank line within the note limit', () => {
    const problem = 'Hold at most 20 decisions, one per line'
    expect(shiftDraftProblem(draft({}, { reserved: Array.from({ length: 21 }, (_, i) => `Q${i}?`) }), NOW)).toBe(problem)
    expect(shiftDraftProblem(draft({}, { reserved: ['Include archived?', '  '] }), NOW)).toBe(problem)
    expect(shiftDraftProblem(draft({}, { reserved: ['x'.repeat(SHIFT_NOTE_CHARS + 1)] }), NOW)).toBe(problem)
    expect(shiftDraftProblem(draft({}, { reserved: Array.from({ length: 20 }, (_, i) => `Q${i}?`) }), NOW)).toBeNull()
  })

  it('pins at most 50 paths, none blank', () => {
    const problem = 'Pin at most 50 paths, one per line'
    expect(shiftDraftProblem(draft({}, { pinned: Array.from({ length: 51 }, (_, i) => `tests/${i}`) }), NOW)).toBe(problem)
    expect(shiftDraftProblem(draft({}, { pinned: ['tests', ' '] }), NOW)).toBe(problem)
    expect(shiftDraftProblem(draft({}, { pinned: Array.from({ length: 50 }, (_, i) => `tests/${i}`) }), NOW)).toBeNull()
  })

  it('refuses a pinned path longer than the confirm takes, saying so, and takes one at the limit', () => {
    const tooLong = `tests/${'x'.repeat(PINNED_PATH_CHARS - 5)}`
    expect(tooLong).toHaveLength(PINNED_PATH_CHARS + 1)
    expect(shiftDraftProblem(draft({}, { pinned: ['tests', tooLong] }), NOW)).toBe('A pinned path is longer than Orbit takes')
    expect(() => parseShiftDraft(draft({}, { pinned: ['tests', tooLong] }))).toThrow('Invalid shift')
    const atLimit = tooLong.slice(0, PINNED_PATH_CHARS)
    expect(shiftDraftProblem(draft({}, { pinned: [atLimit] }), NOW)).toBeNull()
    expect(parseShiftDraft(draft({}, { pinned: [atLimit] })).brief.pinned).toEqual([atLimit])
  })

  it('refuses a pinned path outside the project: absolute, the home shorthand, or climbing out with ..', () => {
    for (const outside of ['/etc/passwd', ' /etc/passwd', '~', '~/notes', '~chad/notes', '..', '../x', 'src/../../x', './../x', 'a/b/../../../c']) {
      expect(shiftDraftProblem(draft({}, { pinned: ['tests', outside] }), NOW)).toBe(`A pinned path must be inside the project: ${outside.trim()}`)
    }
  })

  it('takes a pinned path that stays inside, however it is written', () => {
    for (const inside of ['tests', 'tests/fixtures/', './tests', 'src/../tests', 'a/b/../../c', '..notes', 'dir/..hidden', '.']) {
      expect(shiftDraftProblem(draft({}, { pinned: [inside] }), NOW)).toBeNull()
    }
  })

  it('needs a folder and a model', () => {
    expect(shiftDraftProblem(draft({ folder: '' }), NOW)).toBe('Choose a folder')
    expect(shiftDraftProblem(draft({ model: '' }), NOW)).toBe('Choose a model')
  })

  it('needs a stop time later than now and than the start', () => {
    expect(shiftDraftProblem(draft({ stopStartingAt: Number.NaN }), NOW)).toBe('Choose when to stop starting work')
    expect(shiftDraftProblem(draft({ stopStartingAt: NOW }), NOW)).toBe('"Stop starting work at" must be later than now')
    expect(shiftDraftProblem(draft({ startsAt: NOW + 7_200_000, stopStartingAt: NOW + 3_600_000 }), NOW)).toBe('"Stop starting work at" must be later than now')
    expect(shiftDraftProblem(draft({ startsAt: NOW - 60_000, stopStartingAt: NOW + 1 }), NOW)).toBeNull()
  })
})

const decision = (answer: string | null): ShiftDecision => ({ id: 'd', itemId: 'i', question: 'Q?', recommended: 'A', consequence: 'C', answer, answeredAt: null, createdAt: '' })
const view = (phase: ShiftItemPhase, over: Partial<ShiftItemView> = {}): ShiftItemView => ({
  id: `item-${phase}`,
  outcome: 'Fix it',
  phase,
  phaseDetail: null,
  runId: `run-${phase}`,
  sessionKey: null,
  sourceFolder: '/repo',
  workspace: null,
  branch: null,
  baseCommit: null,
  decisions: [],
  verification: null,
  checkpoints: [],
  summary: null,
  repairs: 0,
  review: null,
  ...over,
})
/** The facts main reads for a link: the view's phase and review, and its open decisions counted. */
const facts = (item: ShiftItemView) => ({ id: item.id, runId: item.runId, phase: item.phase, review: item.review, openDecisions: item.decisions.filter((d) => d.answer === null).length })

describe('item facts', () => {
  const items = [
    view('queued'),
    view('running'),
    view('checking'),
    view('ready'),
    view('ready', { review: 'accepted' }),
    view('ready', { review: 'rework' }),
    view('needs_decision', { decisions: [decision(null), decision(null)] }),
    view('needs_decision', { decisions: [decision('Yes')] }),
    view('check_failed'),
    view('partial'),
    view('interrupted'),
    view('stopped', { decisions: [decision(null)] }),
    view('taken_over', { decisions: [decision(null)] }),
  ]

  it('label an item and say whether it needs the engineer the same from its view or its counted facts', () => {
    for (const item of items) {
      expect(itemLabel(facts(item))).toBe(itemLabel(item))
      expect(itemNeedsYou(facts(item))).toBe(itemNeedsYou(item))
    }
    expect(items.map(itemLabel)).toEqual([
      'Queued',
      'Working',
      'Verifying',
      'Ready for review',
      'Accepted',
      'Rework requested',
      '2 decisions',
      // Held with every decision answered (main moves it on in the same step): never "Waiting on you".
      'Answered',
      'Check failed',
      'Partial, not verified',
      'Interrupted',
      // Stopped or taken over with a decision still open: main takes no answer for it, so it reads as what it is.
      'Stopped',
      'Taken over',
    ])
    expect(items.map(itemNeedsYou)).toEqual([false, false, false, true, false, false, true, false, true, true, true, false, false])
  })

  it('offer review only for a handed-back result not reviewed yet', () => {
    expect(items.map(canReview)).toEqual([false, false, false, true, false, false, false, false, true, true, true, false, false])
  })

  it('offer take over for a live worker, or a settled one not accepted (one sent back for rework included), that has a session', () => {
    expect(items.map(canTakeOver)).toEqual([true, true, true, true, false, true, true, true, true, true, true, false, false])
    expect(canTakeOver(view('running', { runId: null }))).toBe(false)
    expect(canTakeOver(view('check_failed', { review: 'rework' }))).toBe(true)
    expect(canTakeOver(view('check_failed', { review: 'accepted' }))).toBe(false)
  })

  it('take an answer only while the item waits on it, and otherwise say why', () => {
    const finishing = 'The worker is still finishing its turn: answer once it is waiting on you'
    const notResumed = 'Orbit no longer resumes this worker: reply in its session instead'
    const phases: ShiftItemPhase[] = ['queued', 'running', 'checking', 'ready', 'needs_decision', 'check_failed', 'partial', 'interrupted', 'stopped', 'taken_over']
    expect(Object.fromEntries(phases.map((p) => [p, answerProblem(p)]))).toEqual({
      queued: notResumed,
      running: finishing,
      checking: finishing,
      ready: notResumed,
      needs_decision: null,
      check_failed: notResumed,
      partial: notResumed,
      interrupted: notResumed,
      stopped: 'The shift was stopped, so Orbit does not resume its worker',
      taken_over: notResumed,
    })
  })
})

describe('shiftLinksOf', () => {
  const shift = (id: string, sourceRunId: string | null, items: ShiftItemView[]) => ({ id, sourceRunId, items }) as unknown as ShiftView

  it('links each worker to its own item, and a source thread to its newest shift at the item that most needs the engineer', () => {
    const newer = shift('s2', 'source', [view('running', { id: 'a', runId: 'w-a' }), view('needs_decision', { id: 'b', runId: 'w-b', decisions: [decision(null)] })])
    const older = shift('s1', 'source', [view('ready', { id: 'c', runId: 'w-c' })])
    const links = shiftLinksOf([newer, older])
    expect(links.get('w-a')).toEqual({ shiftId: 's2', itemId: 'a', role: 'worker', label: 'Working', needsYou: false })
    expect(links.get('w-b')).toEqual({ shiftId: 's2', itemId: 'b', role: 'worker', label: '1 decision', needsYou: true })
    expect(links.get('w-c')).toEqual({ shiftId: 's1', itemId: 'c', role: 'worker', label: 'Ready for review', needsYou: true })
    // A source never raises its own card: the worker's card does.
    expect(links.get('source')).toEqual({ shiftId: 's2', itemId: 'b', role: 'source', label: '1 decision', needsYou: false })
  })

  it('falls back to a working item, then the first, for the source; a shift with no items links nothing', () => {
    expect(shiftLinksOf([shift('s', 'source', [view('queued', { id: 'q' }), view('checking', { id: 'k' })])]).get('source')).toMatchObject({ itemId: 'k', label: 'Verifying' })
    expect(shiftLinksOf([shift('s', 'source', [view('stopped', { id: 'x' }), view('taken_over', { id: 'y' })])]).get('source')).toMatchObject({ itemId: 'x', label: 'Stopped' })
    expect(shiftLinksOf([shift('s', 'source', [])]).size).toBe(0)
  })

  it('gives the same links from full views and from the counted facts main reads', () => {
    const shifts = [
      shift('s2', 'source', [view('ready', { id: 'a', runId: 'w-a' }), view('needs_decision', { id: 'b', runId: 'w-b', decisions: [decision('Yes'), decision(null)] })]),
      shift('s1', 'other-source', [view('running', { id: 'c', runId: 'w-c' })]),
    ]
    const counted: ShiftLinkFacts[] = shifts.map((s) => ({ id: s.id, sourceRunId: s.sourceRunId, items: s.items.map(facts) }))
    expect(shiftLinksOf(counted)).toEqual(shiftLinksOf(shifts))
  })
})
