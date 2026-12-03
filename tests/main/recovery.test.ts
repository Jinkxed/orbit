// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ProviderHistory, ProviderHistoryTurn, StoredTurn } from '../../src/main/providers/types'
import { reconcileRun } from '../../src/main/recovery'

const SENT_AT = '2026-11-26T10:00:00.000Z'
const LATER = '2026-11-26T10:05:00.000Z'
const EARLIER = '2026-11-26T09:00:00.000Z'

const stored = (over: Partial<StoredTurn> = {}): StoredTurn => ({
  lastUserText: 'Fix the login bug',
  lastUserAt: SENT_AT,
  hasLaterEvent: false,
  isFirst: false,
  ...over,
})

const turn = (over: Partial<ProviderHistoryTurn> = {}): ProviderHistoryTurn => ({
  userText: 'Fix the login bug',
  status: 'completed',
  assistantFinal: 'Fixed it.',
  startedAt: null,
  endedAt: LATER,
  ...over,
})

const history = (
  turns: ProviderHistoryTurn[],
  lastActivityAt: string | null = turns.at(-1)?.endedAt ?? null,
  precision: ProviderHistory['precision'] = 'ms',
): ProviderHistory => ({ turns, lastActivityAt, precision })

describe('reconcileRun', () => {
  it('history null is interrupted when events followed the user message', () => {
    expect(reconcileRun(stored({ hasLaterEvent: true }), null)).toEqual({ kind: 'interrupted' })
  })

  it('history null is delivery uncertain when the last stored event is the user message', () => {
    expect(reconcileRun(stored(), null)).toEqual({ kind: 'delivery_uncertain', text: 'Fix the login bug' })
  })

  it('the last matching completed turn is recovered', () => {
    expect(reconcileRun(stored({ hasLaterEvent: true }), history([turn({ userText: 'Earlier', assistantFinal: 'old' }), turn()]))).toEqual({
      kind: 'recovered',
      assistantFinal: 'Fixed it.',
    })
  })

  it('an attachment-only message matches the turn Claude records as Pasted image, Attached PDF or Attached file, or Codex records with no text', () => {
    for (const userText of ['Pasted image', 'Attached PDF', 'Attached file', '']) {
      expect(reconcileRun(stored({ lastUserText: '', hasLaterEvent: true }), history([turn({ userText })]))).toEqual({
        kind: 'recovered',
        assistantFinal: 'Fixed it.',
      })
    }
    // A turn with text is not that message.
    expect(reconcileRun(stored({ lastUserText: '' }), history([turn()]))).toEqual({ kind: 'interrupted' })
  })

  it('matches after whitespace normalization', () => {
    const h = history([turn({ userText: '  Fix the\n\nlogin   bug ' })])
    expect(reconcileRun(stored(), h)).toEqual({ kind: 'recovered', assistantFinal: 'Fixed it.' })
  })

  it('a display text cut with an ellipsis matches by prefix of the stored text', () => {
    const long = `${'word '.repeat(60)}end`
    const cut = `${long.slice(0, 200)}…`
    expect(reconcileRun(stored({ lastUserText: long }), history([turn({ userText: cut })]))).toEqual({
      kind: 'recovered',
      assistantFinal: 'Fixed it.',
    })
  })

  it('an ellipsis text that is not a prefix of the stored text does not match', () => {
    const h = history([turn({ userText: 'Fix the logout…' })])
    expect(reconcileRun(stored({ hasLaterEvent: true }), h)).toEqual({ kind: 'interrupted' })
  })

  it('a bare ellipsis matches nothing', () => {
    expect(reconcileRun(stored({ hasLaterEvent: true }), history([turn({ userText: '…' })]))).toEqual({ kind: 'interrupted' })
  })

  it('a matching turn still in progress is interrupted', () => {
    const h = history([turn({ status: 'in_progress', assistantFinal: null, endedAt: null })], LATER)
    expect(reconcileRun(stored(), h)).toEqual({ kind: 'interrupted' })
  })

  it('a matching turn that was interrupted or failed is interrupted', () => {
    for (const status of ['interrupted', 'failed'] as const) {
      expect(reconcileRun(stored(), history([turn({ status, assistantFinal: null })]))).toEqual({ kind: 'interrupted' })
    }
  })

  it('a completed turn with assistantFinal null is not recovered', () => {
    expect(reconcileRun(stored(), history([turn({ assistantFinal: null })]))).toEqual({ kind: 'interrupted' })
  })

  it('older completed turn with different text is not recovered', () => {
    const h = history([turn({ userText: 'Something else', endedAt: EARLIER })], EARLIER)
    expect(reconcileRun(stored(), h)).toEqual({ kind: 'delivery_uncertain', text: 'Fix the login bug' })
    expect(reconcileRun(stored({ hasLaterEvent: true }), h)).toEqual({ kind: 'interrupted' })
  })

  it('an older completed turn with the same text that ended before the send is not recovered', () => {
    const h = history([turn({ endedAt: EARLIER })], EARLIER)
    expect(reconcileRun(stored(), h)).toEqual({ kind: 'delivery_uncertain', text: 'Fix the login bug' })
  })

  it('no matching turn and the last stored event is the user message is delivery uncertain', () => {
    expect(reconcileRun(stored(), history([], null))).toEqual({ kind: 'delivery_uncertain', text: 'Fix the login bug' })
  })

  it('no matching turn but activity in the record after the send is interrupted, not uncertain', () => {
    const h = history([turn({ userText: null, status: 'in_progress', assistantFinal: null, endedAt: null })], LATER)
    expect(reconcileRun(stored(), h)).toEqual({ kind: 'interrupted' })
  })

  it('no matching turn with later stored events is interrupted', () => {
    expect(reconcileRun(stored({ hasLaterEvent: true }), history([], null))).toEqual({ kind: 'interrupted' })
  })

  it('no stored user message is interrupted', () => {
    expect(reconcileRun(stored({ lastUserText: null, lastUserAt: null }), history([turn()]))).toEqual({ kind: 'interrupted' })
    expect(reconcileRun(stored({ lastUserText: null, lastUserAt: null }), null)).toEqual({ kind: 'interrupted' })
  })

  describe('a record kept in whole seconds (Codex)', () => {
    // Orbit stored the message 400 ms into the second the record shows.
    const sentMidSecond = stored({ lastUserAt: '2026-11-26T10:00:00.400Z' })
    const SAME_SECOND = '2026-11-26T10:00:00.000Z'
    const SECOND_BEFORE = '2026-11-26T09:59:59.000Z'

    it('a matching turn that ended in the same second as the send is not before it, and is recovered', () => {
      expect(reconcileRun(sentMidSecond, history([turn({ endedAt: SAME_SECOND })], SAME_SECOND, 's'))).toEqual({
        kind: 'recovered',
        assistantFinal: 'Fixed it.',
      })
    })

    it('a matching turn that ended the second before the send answered an earlier send', () => {
      const h = history([turn({ endedAt: SECOND_BEFORE })], SECOND_BEFORE, 's')
      expect(reconcileRun(sentMidSecond, h)).toEqual({ kind: 'delivery_uncertain', text: 'Fix the login bug' })
    })

    it('activity in the same second as the send counts as after it', () => {
      expect(reconcileRun(sentMidSecond, history([], SAME_SECOND, 's'))).toEqual({ kind: 'interrupted' })
      expect(reconcileRun(sentMidSecond, history([], SECOND_BEFORE, 's'))).toEqual({
        kind: 'delivery_uncertain',
        text: 'Fix the login bug',
      })
    })

    it('a record kept in milliseconds still compares exactly', () => {
      expect(reconcileRun(sentMidSecond, history([turn({ endedAt: SAME_SECOND })], SAME_SECOND, 'ms'))).toEqual({
        kind: 'delivery_uncertain',
        text: 'Fix the login bug',
      })
    })
  })
})
