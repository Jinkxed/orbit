// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { STANDING_RUNS_MAX } from '../../../src/shared/standing'
import { PENDING_HOLD_MS, ToolCallLineReader } from '../../../src/main/tickets/parse'
import { routineUrl } from '../../../src/main/tickets/routines'
import { http, listBody, listRunsBody, run, RUN_ID, RUN_URL, trigger, TRIGGER_ID, triggerCall, triggerResult } from './routineFixtures'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const T1 = '2026-12-03T11:00:00.000Z'
const T2 = '2026-12-03T11:00:02.000Z'

/** Feeds lines at consecutive byte offsets, as the scanner does; returns the offset past the last. */
function feedAll(reader: ToolCallLineReader, lines: string[], from = 0): number {
  let at = from
  for (const line of lines) {
    reader.feed(line, at)
    at += Buffer.byteLength(line) + 1
  }
  return at
}

const claudeReader = () => new ToolCallLineReader('claude', () => NOW)

describe('ToolCallLineReader: RemoteTrigger results', () => {
  it('a list yields every routine, at its result line time, without the prompt or failure text', () => {
    const reader = claudeReader()
    const other = trigger({ id: 'trig_01CCCCCCCCCCCCCCCCCCCCCC', name: 'Weekly digest', enabled: false, last_run: null })
    feedAll(reader, [triggerCall('toolu_1', { action: 'list' }, T1), triggerResult('toolu_1', http(listBody([trigger(), other])), T2)])
    const finds = reader.routineFinds()
    expect(finds.routines).toEqual([
      {
        at: Date.parse(T2),
        routine: {
          id: TRIGGER_ID,
          name: 'Nightly dependency audit',
          cron: '0 9 * * 1-5',
          enabled: true,
          endedReason: null,
          suspensionReason: null,
          lastRun: {
            status: 'ROUTINE_RUN_STATUS_SUCCEEDED',
            firedAt: '2026-12-02T09:00:00.000Z',
            finishedAt: '2026-12-02T09:04:00.000Z',
            sessionId: RUN_ID,
          },
        },
      },
      {
        at: Date.parse(T2),
        routine: {
          id: 'trig_01CCCCCCCCCCCCCCCCCCCCCC',
          name: 'Weekly digest',
          cron: '0 9 * * 1-5',
          enabled: false,
          endedReason: null,
          suspensionReason: null,
          lastRun: null,
        },
      },
    ])
    // A complete list (has_more false) names every routine there is.
    expect(finds.lists).toEqual([{ ids: [TRIGGER_ID, 'trig_01CCCCCCCCCCCCCCCCCCCCCC'], at: Date.parse(T2) }])
    expect(JSON.stringify(finds)).not.toMatch(/PROMPT TEXT|FAILURE TEXT|mcp\.linear/)
    expect(reader.finds()).toEqual({ created: [], seen: [] })
  })

  it('an empty first page with no more pages is a complete list of no routines', () => {
    const reader = claudeReader()
    feedAll(reader, [triggerCall('toolu_1', { action: 'list' }, T1), triggerResult('toolu_1', http(listBody([])), T2)])
    expect(reader.routineFinds()).toEqual({ routines: [], lists: [{ ids: [], at: Date.parse(T2) }], runs: [] })
  })

  it('a list that does not say whether more pages follow is no complete list', () => {
    const reader = claudeReader()
    feedAll(reader, [triggerCall('toolu_1', { action: 'list' }, T1), triggerResult('toolu_1', http({ data: [trigger()] }), T2)])
    expect(reader.routineFinds().routines.map((r) => r.routine.id)).toEqual([TRIGGER_ID])
    expect(reader.routineFinds().lists).toEqual([])
  })

  it('a list with more pages is no complete list', () => {
    const reader = claudeReader()
    feedAll(reader, [triggerCall('toolu_1', { action: 'list' }, T1), triggerResult('toolu_1', http(listBody([trigger()], true)), T2)])
    expect(reader.routineFinds().routines.map((r) => r.routine.id)).toEqual([TRIGGER_ID])
    expect(reader.routineFinds().lists).toEqual([])
  })

  it('a last page asked with a cursor is no complete list, so the earlier pages\' routines are not taken as gone', () => {
    const reader = claudeReader()
    feedAll(reader, [
      triggerCall('toolu_1', { action: 'list', cursor: 'page-2' }, T1),
      triggerResult('toolu_1', http(listBody([trigger({ id: 'trig_01DDDDDDDDDDDDDDDDDDDDDD' })])), T2),
    ])
    expect(reader.routineFinds().routines.map((r) => r.routine.id)).toEqual(['trig_01DDDDDDDDDDDDDDDDDDDDDD'])
    expect(reader.routineFinds().lists).toEqual([])
  })

  it('create and update yield their trigger, with next_run_at, and no last_run when the result carries none', () => {
    const reader = claudeReader()
    const created = trigger({ next_run_at: '2026-12-04T09:00:00.000Z', run_once_at: '' })
    delete (created as Record<string, unknown>).last_run
    feedAll(reader, [
      triggerCall('toolu_c', { action: 'create', body: { name: 'x' } }, T1),
      triggerResult('toolu_c', http({ outcome: 'CREATE_TRIGGER_OUTCOME_CREATED', trigger: created }), T1),
      triggerCall('toolu_u', { action: 'update', trigger_id: TRIGGER_ID, body: { enabled: false } }, T2),
      triggerResult('toolu_u', http({ trigger: { ...created, enabled: false, name: 'Renamed audit' } }), T2),
    ])
    const routines = reader.routineFinds().routines
    expect(routines.map(({ routine, at }) => [routine.name, routine.enabled, routine.nextRunAt, 'lastRun' in routine, at])).toEqual([
      ['Nightly dependency audit', true, '2026-12-04T09:00:00.000Z', false, Date.parse(T1)],
      ['Renamed audit', false, '2026-12-04T09:00:00.000Z', false, Date.parse(T2)],
    ])
    expect(reader.routineFinds().lists).toEqual([])
  })

  it('get yields its trigger', () => {
    const reader = claudeReader()
    feedAll(reader, [
      triggerCall('toolu_g', { action: 'get', trigger_id: TRIGGER_ID }, T1),
      triggerResult('toolu_g', http({ trigger: trigger({ suspension_reason: 'SUSPENDED_BILLING' }) }), T2),
    ])
    expect(reader.routineFinds().routines.map((r) => r.routine.suspensionReason)).toEqual(['SUSPENDED_BILLING'])
  })

  it('list_runs yields the routine runs newest first, capped, keeping only https claude.ai pages', () => {
    const reader = claudeReader()
    const runs = [
      run({ id: 'cse_old', created_at: '2026-11-01T09:00:00.000Z', url: 'http://claude.ai/code/session_old' }),
      run(),
      run({ id: 'cse_evil', created_at: '2026-11-02T09:00:00.000Z', url: 'https://claude.ai.evil.example/code/x' }),
      ...Array.from({ length: STANDING_RUNS_MAX }, (_, i) =>
        run({ id: `cse_filler${i}`, created_at: `2026-10-${String(10 + i).padStart(2, '0')}T09:00:00.000Z` }),
      ),
    ]
    feedAll(reader, [
      triggerCall('toolu_r', { action: 'list_runs', trigger_id: TRIGGER_ID }, T1),
      triggerResult('toolu_r', http(listRunsBody(runs)), T2),
    ])
    const [found] = reader.routineFinds().runs
    expect(found.routineId).toBe(TRIGGER_ID)
    expect(found.at).toBe(Date.parse(T2))
    expect(found.runs).toHaveLength(STANDING_RUNS_MAX)
    expect(found.runs.slice(0, 3)).toEqual([
      { id: RUN_ID, status: 'active', workerStatus: 'idle', createdAt: '2026-12-02T09:00:01.000Z', url: RUN_URL },
      { id: 'cse_evil', status: 'active', workerStatus: 'idle', createdAt: '2026-11-02T09:00:00.000Z', url: null },
      { id: 'cse_old', status: 'active', workerStatus: 'idle', createdAt: '2026-11-01T09:00:00.000Z', url: null },
    ])
  })

  it('list_runs takes the routine from the call when its result does not name it', () => {
    const reader = claudeReader()
    feedAll(reader, [
      triggerCall('toolu_r', { action: 'list_runs', trigger_id: 'trig_fromcall' }, T1),
      triggerResult('toolu_r', http(listRunsBody([run()], null)), T2),
    ])
    expect(reader.routineFinds().runs.map((r) => r.routineId)).toEqual(['trig_fromcall'])
  })

  it('ignores errors, refusals, other actions, results without a time, and Codex records', () => {
    const reader = claudeReader()
    feedAll(reader, [
      triggerCall('toolu_e', { action: 'list' }, T1),
      triggerResult('toolu_e', http({ error: 'nope' }, 500), T2),
      triggerCall('toolu_p', { action: 'update', trigger_id: TRIGGER_ID, body: {} }, T1),
      triggerResult('toolu_p', 'Permission to use RemoteTrigger was denied.', T2),
      triggerCall('toolu_l', { action: 'get_run_log', session_id: RUN_ID }, T1),
      triggerResult('toolu_l', http({ trigger: trigger() }), T2),
      triggerCall('toolu_n', { action: 'list' }, T1),
      // A copy of the request (no timestamp) cannot be placed in time.
      triggerResult('toolu_n', http(listBody([trigger()])), null),
    ])
    expect(reader.routineFinds()).toEqual({ routines: [], lists: [], runs: [] })
    const codex = new ToolCallLineReader('codex', () => NOW)
    feedAll(codex, [triggerCall('toolu_1', { action: 'list' }, T1), triggerResult('toolu_1', http(listBody([trigger()])), T2)])
    expect(codex.routineFinds().routines).toEqual([])
  })

  it('a call whose result is past a cut read holds the read at the call, and the next read from there finds it', () => {
    const call = triggerCall('toolu_h', { action: 'list' }, new Date(NOW - 60_000).toISOString())
    const result = triggerResult('toolu_h', http(listBody([trigger()])), new Date(NOW - 59_000).toISOString())
    const filler = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } })
    const first = claudeReader()
    const callAt = feedAll(first, [filler])
    const end = feedAll(first, [call], callAt)
    // The read stopped before the result: the call holds the next read at its own line, whatever its age.
    expect(first.resumeAt(end, { from: 0 })).toBe(callAt)
    expect(first.routineFinds().routines).toEqual([])
    // Read to the record's end with no result yet: held while the call is recent, passed once it is stale.
    expect(first.resumeAt(end)).toBe(callAt)
    const stale = new ToolCallLineReader('claude', () => NOW + PENDING_HOLD_MS)
    feedAll(stale, [call], callAt)
    expect(stale.resumeAt(end)).toBe(end)
    const second = claudeReader()
    const after = feedAll(second, [call, result], callAt)
    expect(second.routineFinds().routines.map((r) => r.routine.id)).toEqual([TRIGGER_ID])
    expect(second.resumeAt(after)).toBe(after)
  })
})

describe('routineUrl', () => {
  it('passes only https pages on claude.ai itself', () => {
    expect(routineUrl(RUN_URL)).toBe(RUN_URL)
    expect(routineUrl('http://claude.ai/code/x')).toBeNull()
    expect(routineUrl('https://claude.ai.evil.example/code/x')).toBeNull()
    expect(routineUrl('https://evil.example/https://claude.ai/')).toBeNull()
    expect(routineUrl('javascript:alert(1)')).toBeNull()
    expect(routineUrl(null)).toBeNull()
  })
})
