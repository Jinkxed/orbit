import { describe, expect, it } from 'vitest'
import { runHeader, runState, STOPPING, WAITING_FOR_YOU, WORKING } from '../../src/shared/runs'
import type { BackgroundJob, Run } from '../../src/shared/types'

const NOW = new Date('2026-12-09T15:07:00').getTime()
const loop: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }

/** Only the fields runState and runHeader read; the rest of a Run does not bear on its header. */
const runOf = (over: Partial<Run>): Run => ({ provider: 'claude', status: 'running', hasOutput: true, waitsOnYou: false, outside: null, ...over }) as Run

describe('runHeader', () => {
  it('says Waiting for you while an approval or question is open, Working once none is', () => {
    expect(runHeader(runOf({}), ['question'], NOW)).toBe(WAITING_FOR_YOU)
    expect(runHeader(runOf({}), ['approval'], NOW)).toBe(WAITING_FOR_YOU)
    expect(runHeader(runOf({}), [], NOW)).toBe(WORKING)
  })

  it("says Stopping while Chad's Stop is under way, an open request or not", () => {
    expect(runHeader(runOf({ stopping: true }), ['question'], NOW)).toEqual({ text: STOPPING, tone: 'tertiary' })
  })

  it('with nothing open, reads as runState: a question written as text while a loop still runs works in background', () => {
    const asked = runOf({ status: 'idle', waitsOnYou: true, outside: { jobs: [loop], recordActivityAt: new Date(NOW).toISOString() } as Run['outside'] })
    expect(runHeader(asked, [], NOW)).toEqual(runState(asked, NOW))
    expect(runHeader(asked, [], NOW).text).toBe('Working in background')
    expect(runHeader({ ...asked, outside: null }, [], NOW)).toBe(WAITING_FOR_YOU)
  })
})
