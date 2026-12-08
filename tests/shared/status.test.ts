import { describe, expect, it } from 'vitest'
import { BACKGROUND_STALE_AFTER_MS, formatTime, isActive, isStale, isTerminal, liveBackgroundJobs, needsYouReason, runLooping, runWaitingReason, OUTSIDE_STALE_AFTER_MS, stopOwed, turnLive, turnWorking } from '../../src/shared/status'
import type { BackgroundJob, RunStatus } from '../../src/shared/types'

const NOW = new Date('2026-11-25T15:07:00')

describe('turnWorking', () => {
  it("a running run Orbit drives works however quiet: Orbit's supervisor owns its process", () => {
    expect(turnWorking({ status: 'running' }, NOW.getTime())).toBe(true)
    expect(turnWorking({ status: 'idle' }, NOW.getTime())).toBe(false)
  })

  it('an observed running run works only while its turn is live', () => {
    const recent = new Date(NOW.getTime() - 60_000).toISOString()
    const quiet = new Date(NOW.getTime() - OUTSIDE_STALE_AFTER_MS).toISOString()
    const observed = (processRunning: boolean | null, at: string) => ({ status: 'running' as RunStatus, liveness: { processRunning, recordActivityAt: at } })
    expect(turnWorking(observed(null, recent), NOW.getTime())).toBe(true)
    expect(turnWorking(observed(true, quiet), NOW.getTime())).toBe(true)
    expect(turnWorking(observed(null, quiet), NOW.getTime())).toBe(false)
    expect(turnWorking(observed(false, recent), NOW.getTime())).toBe(false)
  })
})

describe('needs you reasons', () => {
  it('the most explicit reason wins: approval, then question, then text; none when nothing applies', () => {
    expect(needsYouReason('text', 'question', 'approval')).toBe('approval')
    expect(needsYouReason('text', 'question')).toBe('question')
    expect(needsYouReason(false, 'text', null, undefined)).toBe('text')
    expect(needsYouReason(false, null, undefined)).toBeUndefined()
    expect(needsYouReason()).toBeUndefined()
  })

  it("a run's reason: its open request kinds, then a question asked in text while no turn runs and it did not fail", () => {
    const idle = { status: 'idle' as const, waitsOnYou: true }
    expect(runWaitingReason(idle, [])).toBe('text')
    expect(runWaitingReason(idle, ['question'])).toBe('question')
    expect(runWaitingReason(idle, ['question', 'approval'])).toBe('approval')
    expect(runWaitingReason({ status: 'running', waitsOnYou: true }, [])).toBeUndefined()
    expect(runWaitingReason({ status: 'failed', waitsOnYou: true }, [])).toBeUndefined()
    expect(runWaitingReason({ status: 'running', waitsOnYou: false }, ['approval'])).toBe('approval')
  })
})

describe('status helpers', () => {
  it('isActive and isTerminal split the run statuses', () => {
    const all: RunStatus[] = ['starting', 'running', 'idle', 'completed', 'failed', 'interrupted']
    expect(all.filter(isActive)).toEqual(['starting', 'running'])
    expect(all.filter(isTerminal)).toEqual(['completed', 'failed', 'interrupted'])
  })

  it('isStale is true from `after` on, and never without a time', () => {
    const AFTER = 5 * 60_000
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
    expect(isStale(at(AFTER - 1), NOW, AFTER)).toBe(false)
    expect(isStale(at(AFTER), NOW, AFTER)).toBe(true)
    expect(isStale(at(AFTER), NOW.getTime(), AFTER)).toBe(true)
    expect(isStale(null, NOW, AFTER)).toBe(false)
    // Epoch ms reads the same as ISO text.
    expect(isStale(NOW.getTime() - AFTER + 1, NOW, AFTER)).toBe(false)
    expect(isStale(NOW.getTime() - AFTER, NOW, AFTER)).toBe(true)
  })

  it('turnLive: a known process decides; with none known, a record written within OUTSIDE_STALE_AFTER_MS', () => {
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
    const now = NOW.getTime()
    expect(turnLive(true, at(10 * OUTSIDE_STALE_AFTER_MS), now)).toBe(true)
    expect(turnLive(true, null, now)).toBe(true)
    expect(turnLive(false, at(0), now)).toBe(false)
    expect(turnLive(null, at(OUTSIDE_STALE_AFTER_MS - 1), now)).toBe(true)
    expect(turnLive(null, at(OUTSIDE_STALE_AFTER_MS), now)).toBe(false)
    expect(turnLive(null, null, now)).toBe(false)
  })

  it('loop jobs never go stale while the process lives', () => {
    const loop: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }
    const agent: BackgroundJob = { id: 'agent-1', kind: 'agent', name: 'Review the diff', startedAt: null, activity: null }
    // Its record last written an hour past the staleness bound: the agent no longer counts, the scheduled loop does.
    const old = new Date(NOW.getTime() - BACKGROUND_STALE_AFTER_MS - 3_600_000).toISOString()
    expect(liveBackgroundJobs([agent, loop], old, NOW.getTime())).toEqual([loop])
    expect(liveBackgroundJobs([agent], old, NOW.getTime())).toEqual([])
    // Written lately: both count.
    expect(liveBackgroundJobs([agent, loop], NOW.toISOString(), NOW.getTime())).toEqual([agent, loop])
  })

  it('a loop with an end counts until it, however lately its record was written', () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString()
    const expiring: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null, until: at(1) }
    const wakeup: BackgroundJob = { id: 'loop-wakeup', kind: 'loop', name: 'check CI', startedAt: null, activity: null, until: at(0) }
    expect(liveBackgroundJobs([expiring, wakeup], NOW.toISOString(), NOW.getTime())).toEqual([expiring])
    expect(liveBackgroundJobs([expiring], NOW.toISOString(), NOW.getTime() + 1)).toEqual([])
  })

  it('runLooping: a run whose record shows a loop still counting', () => {
    const loop: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }
    const agent: BackgroundJob = { ...loop, id: 'a1', kind: 'agent' }
    const outside = (jobs: BackgroundJob[]) => ({ outside: { jobs, recordActivityAt: NOW.toISOString() } })
    expect(runLooping(outside([agent, loop]), NOW.getTime())).toBe(true)
    expect(runLooping(outside([agent]), NOW.getTime())).toBe(false)
    expect(runLooping(outside([{ ...loop, until: NOW.toISOString() }]), NOW.getTime())).toBe(false)
    expect(runLooping({ outside: null }, NOW.getTime())).toBe(false)
  })

  it('stopOwed: a loop still counting, or what the last Stop could not stop', () => {
    const loop: BackgroundJob = { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK', startedAt: null, activity: null }
    expect(stopOwed({ outside: { jobs: [loop], recordActivityAt: NOW.toISOString() } }, NOW.getTime())).toBe(true)
    expect(stopOwed({ outside: null, stopUnfinished: true }, NOW.getTime())).toBe(true)
    expect(stopOwed({ outside: { jobs: [], recordActivityAt: NOW.toISOString() } }, NOW.getTime())).toBe(false)
  })

  it('formatTime reads hour and minute with a plain space', () => {
    expect(formatTime(new Date('2026-11-25T15:07:00'))).toBe('3:07 PM')
  })
})
