import { describe, expect, it } from 'vitest'
import { BACKGROUND_STALE_AFTER_MS, deriveGoalStatus, formatTime, isActive, isStale, isTerminal, liveBackgroundJobs, needsYouReason, runLooping, runWaitingReason, OUTSIDE_STALE_AFTER_MS, stopOwed, turnLive, type StatusInput } from '../../src/shared/status'
import type { BackgroundJob, RunStatus } from '../../src/shared/types'
import { fakeJobs } from '../fakeJobs'

const NOW = new Date('2026-11-25T15:07:00')

type RunIn = StatusInput['runs'][number]
const run = (id: string, title: string, status: RunStatus, over: Partial<RunIn> = {}): RunIn => ({
  id,
  title,
  status,
  endedAt: null,
  hasOutput: false,
  outputSeenAt: null,
  waitsOnYou: false,
  ...over,
})
const pend = (runId: string, state: 'open' | 'answered' | 'expired' = 'open') => ({
  runId,
  kind: 'approval' as const,
  state,
})
const input = (over: Partial<StatusInput>): StatusInput => ({ doneAt: null, runs: [], pending: [], ...over })

describe('deriveGoalStatus', () => {
  it('two open pendings, answer one, still needs_you', () => {
    const runs = [run('a', 'Workbook check', 'running'), run('b', 'Draft', 'running')]
    const both = deriveGoalStatus(input({ runs, pending: [pend('a'), pend('b')] }), NOW)
    expect(both.status).toBe('needs_you')
    const one = deriveGoalStatus(input({ runs, pending: [pend('a', 'answered'), pend('b')] }), NOW)
    expect(one.status).toBe('needs_you')
  })

  it('answer both, recompute to working because another run runs', () => {
    const runs = [run('a', 'Workbook check', 'running'), run('b', 'Draft', 'running')]
    const r = deriveGoalStatus(input({ runs, pending: [pend('a', 'answered'), pend('b', 'answered')] }), NOW)
    expect(r.status).toBe('working')
  })

  it('all runs completed with unseen output is ready_to_review', () => {
    const runs = [run('a', 'Workbook check', 'completed', { hasOutput: true })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({
      status: 'ready_to_review',
      summary: 'Workbook check ready',
      background: 0,
    })
  })

  it('output seen is ready', () => {
    const runs = [run('a', 'Workbook check', 'completed', { hasOutput: true, outputSeenAt: NOW.toISOString() })]
    expect(deriveGoalStatus(input({ runs }), NOW).status).toBe('ready')
  })

  it('run completed does not yield done', () => {
    const runs = [run('a', 'Workbook check', 'completed', { endedAt: NOW.toISOString() })]
    expect(deriveGoalStatus(input({ runs }), NOW).status).not.toBe('done')
  })

  it('doneAt wins over open pending', () => {
    const runs = [run('a', 'Workbook check', 'running')]
    const r = deriveGoalStatus(input({ doneAt: NOW.toISOString(), runs, pending: [pend('a')] }), NOW)
    expect(r.status).toBe('done')
  })

  it("a running run Orbit drives is working however quiet: Orbit's supervisor owns its process", () => {
    const runs = [run('a', 'Workbook check', 'running')]
    expect(deriveGoalStatus(input({ runs }), NOW)).toMatchObject({ status: 'working', summary: 'Workbook check running' })
  })

  it('an observed running run is working only while its turn is live; stopped, it neither works nor reads as working', () => {
    const recent = new Date(NOW.getTime() - 60_000).toISOString()
    const quiet = new Date(NOW.getTime() - OUTSIDE_STALE_AFTER_MS).toISOString()
    const observed = (processRunning: boolean | null, at: string) => [run('a', 'Workbook check', 'running', { liveness: { processRunning, recordActivityAt: at } })]
    expect(deriveGoalStatus(input({ runs: observed(null, recent) }), NOW)).toMatchObject({ status: 'working', summary: 'Workbook check running' })
    expect(deriveGoalStatus(input({ runs: observed(true, quiet) }), NOW)).toMatchObject({ status: 'working', summary: 'Workbook check running' })
    // Stopped: not working, and the summary says it stopped rather than leaving it out.
    expect(deriveGoalStatus(input({ runs: observed(null, quiet) }), NOW)).toEqual({ status: 'ready', summary: 'Workbook check stopped', background: 0 })
    expect(deriveGoalStatus(input({ runs: observed(false, recent) }), NOW)).toEqual({ status: 'ready', summary: 'Workbook check stopped', background: 0 })
  })

  it('failed run with no others is ready with summary Draft failed', () => {
    const runs = [run('a', 'Draft', 'failed', { endedAt: NOW.toISOString() })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({ status: 'ready', summary: 'Draft failed', background: 0 })
  })

  it('mixed: Workbook check running and Draft ready', () => {
    const runs = [
      run('b', 'Draft', 'completed', { hasOutput: true }),
      run('a', 'Workbook check', 'running'),
    ]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({
      status: 'working',
      summary: 'Workbook check running · Draft ready',
      background: 0,
    })
  })

  it('a filed session working in background keeps the goal working, in background with its jobs, until 6 h quiet', () => {
    const outside = (jobs: number, msAgo = 60_000) => ({ outside: { jobs: fakeJobs(jobs), recordActivityAt: new Date(NOW.getTime() - msAgo).toISOString() } })
    const runs = [run('a', 'Review gate', 'idle', outside(2)), run('b', 'Suite', 'idle', outside(1))]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({
      status: 'working',
      summary: 'Review gate working in background · Suite working in background',
      background: 3,
    })
    // A live turn anywhere: plain working.
    expect(deriveGoalStatus(input({ runs: [...runs, run('c', 'Draft', 'running')] }), NOW)).toMatchObject({ status: 'working', background: 0 })
    // Six hours without a write: the jobs no longer count.
    expect(deriveGoalStatus(input({ runs: [run('a', 'Review gate', 'idle', outside(2, BACKGROUND_STALE_AFTER_MS))] }), NOW)).toEqual({ status: 'ready', summary: '', background: 0 })
    // An open request still wins.
    expect(deriveGoalStatus(input({ runs, pending: [pend('a')] }), NOW).status).toBe('needs_you')
  })

  it("a goal in background names the jobs that have a name; an agent's recent step keeps them live past 6 h of record quiet", () => {
    const old = new Date(NOW.getTime() - BACKGROUND_STALE_AFTER_MS - 60_000).toISOString()
    const named = { ...fakeJobs(1)[0]!, name: 'Build approval box' }
    const agent = { id: 'a1', kind: 'agent' as const, name: 'Long review', startedAt: null, activity: { tool: null, text: 'Still reading', at: new Date(NOW.getTime() - 60_000).toISOString() } }
    const runs = [run('a', 'Review gate', 'idle', { outside: { jobs: [named, ...fakeJobs(1)], recordActivityAt: new Date(NOW.getTime() - 60_000).toISOString() } }), run('b', 'Long', 'idle', { outside: { jobs: [agent], recordActivityAt: old } })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toMatchObject({ status: 'working', background: 3, jobs: ['Build approval box', 'Long review'] })
    // The same agent quiet as long as its record: no longer counted.
    const quiet = { ...agent, activity: { ...agent.activity, at: old } }
    expect(deriveGoalStatus(input({ runs: [run('b', 'Long', 'idle', { outside: { jobs: [quiet], recordActivityAt: old } })] }), NOW)).toEqual({ status: 'ready', summary: '', background: 0 })
  })

  it('failed run with unseen output still reads failed', () => {
    const runs = [run('a', 'Draft', 'failed', { hasOutput: true, endedAt: NOW.toISOString() })]
    expect(deriveGoalStatus(input({ runs }), NOW).summary).toBe('Draft failed')
  })

  it('an idle run whose turn ended on a question written as text needs you, over its unseen output', () => {
    const runs = [run('a', 'Draft', 'idle', { hasOutput: true, waitsOnYou: true }), run('b', 'Workbook check', 'completed', { hasOutput: true })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({
      status: 'needs_you',
      summary: 'Draft needs you · Workbook check ready',
      background: 0,
      waitingReason: 'text',
    })
  })

  it('a run with the flag still set reads working while a turn runs, not needs you', () => {
    const runs = [run('a', 'Draft', 'running', { waitsOnYou: true })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({ status: 'working', summary: 'Draft running', background: 0 })
  })

  it('a run not flagged stays ready to review', () => {
    const runs = [run('a', 'Draft', 'idle', { hasOutput: true, waitsOnYou: false })]
    expect(deriveGoalStatus(input({ runs }), NOW)).toEqual({ status: 'ready_to_review', summary: 'Draft ready', background: 0 })
  })

  it('doneAt wins over a run waiting on a question written as text', () => {
    const runs = [run('a', 'Draft', 'idle', { waitsOnYou: true })]
    expect(deriveGoalStatus(input({ doneAt: NOW.toISOString(), runs }), NOW).status).toBe('done')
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

  it("a goal's reason is the most explicit across its waiting runs, only while it needs you", () => {
    const runs = [run('a', 'Draft', 'idle', { waitsOnYou: true }), run('b', 'Check', 'running'), run('c', 'Ask', 'running')]
    const question = { runId: 'c', kind: 'question' as const, state: 'open' as const }
    expect(deriveGoalStatus(input({ runs }), NOW).waitingReason).toBe('text')
    expect(deriveGoalStatus(input({ runs, pending: [question] }), NOW).waitingReason).toBe('question')
    expect(deriveGoalStatus(input({ runs, pending: [question, pend('b')] }), NOW).waitingReason).toBe('approval')
    // Answered or expired requests name nothing; a done goal names nothing however its runs wait.
    expect(deriveGoalStatus(input({ runs, pending: [{ ...question, state: 'answered' }, pend('b', 'expired')] }), NOW).waitingReason).toBe('text')
    expect(deriveGoalStatus(input({ doneAt: NOW.toISOString(), runs, pending: [pend('b')] }), NOW)).not.toHaveProperty('waitingReason')
    expect(deriveGoalStatus(input({ runs: [run('b', 'Check', 'running')] }), NOW)).not.toHaveProperty('waitingReason')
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

  it("a run whose Stop is under way reads stopping in its goal's summary", () => {
    const stopping = { id: 'r1', title: 'Deploy check', status: 'idle' as RunStatus, endedAt: null, hasOutput: false, outputSeenAt: null, waitsOnYou: false, stopping: true }
    expect(deriveGoalStatus({ doneAt: null, runs: [stopping], pending: [] }, NOW).summary).toBe('Deploy check stopping')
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
