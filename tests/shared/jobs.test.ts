import { describe, expect, it } from 'vitest'
import { jobLabel, knownNames, writesOwnRecords } from '../../src/shared/jobs'
import { BACKGROUND_STALE_AFTER_MS, liveBackgroundJobs } from '../../src/shared/status'
import type { BackgroundJob } from '../../src/shared/types'

describe('workflow jobs as cards show them', () => {
  it('a workflow is labelled by its name, else as a workflow; a named one is among the known names', () => {
    expect(jobLabel({ kind: 'workflow', name: 'review-panel' })).toBe('review-panel')
    expect(jobLabel({ kind: 'workflow', name: null })).toBe('Workflow')
    expect(knownNames([{ kind: 'workflow', name: 'review-panel' }, { kind: 'workflow', name: null }])).toEqual(['review-panel'])
  })

  it('a workflow counts while its newest agent writes, though the session has gone quiet, and goes stale with it', () => {
    const now = Date.parse('2026-12-04T12:00:00.000Z')
    const quiet = new Date(now - 2 * BACKGROUND_STALE_AFTER_MS).toISOString()
    const workflow = (at: number): BackgroundJob => ({
      id: 'w1',
      kind: 'workflow',
      name: 'review-panel',
      startedAt: quiet,
      runId: 'wf_1',
      activity: { tool: null, text: 'Reviewing', at: new Date(at).toISOString() },
    })
    expect(liveBackgroundJobs([workflow(now - 1_000)], quiet, now).map((j) => j.id)).toEqual(['w1'])
    expect(liveBackgroundJobs([workflow(now - BACKGROUND_STALE_AFTER_MS - 1_000)], quiet, now)).toEqual([])
  })
})

describe('writesOwnRecords', () => {
  it('holds for agents and workflows, whose own transcripts keep them live, and not for shells or loops', () => {
    expect((['agent', 'workflow', 'shell', 'loop'] as const).filter(writesOwnRecords)).toEqual(['agent', 'workflow'])
  })
})
