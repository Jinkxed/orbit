import { describe, expect, it } from 'vitest'
import type { AgentChoice } from '../../src/shared/types'
import {
  briefOrder,
  changesWords,
  DEFAULT_SHIFT_SETTINGS,
  nextNightStart,
  nightWords,
  parseShiftSettings,
  runCounts,
  runSummary,
  shiftModel,
  shiftStartingChoice,
  type ShiftItemPhase,
  type ShiftRunItem,
} from '../../src/shared/shifts'

// What the Shifts page, the morning brief and the runner read from a run and from Settings > Shifts, derived the same
// way in the window and in main.

const item = (id: string, phase: ShiftItemPhase): ShiftRunItem => ({
  id,
  task: `Task ${id}`,
  folder: '/repo',
  model: null,
  effort: null,
  phase,
  phaseDetail: null,
  runId: null,
  check: null,
  changes: null,
  summary: null,
})

describe('runCounts and runSummary', () => {
  it('counts done and what needs the user (waiting on them, a failed check, a failure)', () => {
    const items = [
      item('a', 'done'),
      item('b', 'done'),
      item('c', 'needs_you'),
      item('d', 'check_failed'),
      item('e', 'failed'),
      item('f', 'working'),
      item('g', 'checking'),
      item('h', 'waiting'),
      item('i', 'stopped'),
      item('j', 'not_started'),
    ]
    expect(runCounts({ items })).toEqual({ done: 2, needsYou: 3, total: 10 })
    expect(runSummary({ items })).toBe('2 of 10 done · 3 need you')
  })

  it('says "needs" for one and leaves the part out for none', () => {
    expect(runSummary({ items: [item('a', 'done'), item('b', 'failed')] })).toBe('1 of 2 done · 1 needs you')
    expect(runSummary({ items: [item('a', 'done'), item('b', 'working')] })).toBe('1 of 2 done')
    expect(runSummary({ items: [] })).toBe('0 of 0 done')
  })
})

describe('briefOrder', () => {
  it('puts what needs the user first, then not started or stopped, then done, then what still runs, each in its order', () => {
    const items = [
      item('working', 'working'),
      item('done1', 'done'),
      item('stopped', 'stopped'),
      item('failed', 'failed'),
      item('waiting', 'waiting'),
      item('needs', 'needs_you'),
      item('done2', 'done'),
      item('notStarted', 'not_started'),
      item('checkFailed', 'check_failed'),
      item('checking', 'checking'),
    ]
    expect(briefOrder(items).map((i) => i.id)).toEqual(['failed', 'needs', 'checkFailed', 'stopped', 'notStarted', 'done1', 'done2', 'working', 'waiting', 'checking'])
    // A copy: the run's own order is left as it was.
    expect(items[0]!.id).toBe('working')
  })
})

describe('changesWords', () => {
  it('says files and lines, or that nothing changed', () => {
    expect(changesWords({ files: 3, added: 40, removed: 12 })).toBe('3 files, +40 −12')
    expect(changesWords({ files: 1, added: 0, removed: 0 })).toBe('1 file, +0 −0')
    expect(changesWords({ files: 0, added: 0, removed: 0 })).toBe('No changes')
  })
})

describe('parseShiftSettings', () => {
  it('reads every field, days sorted and each once', () => {
    const raw = JSON.stringify({ nightTime: '23:30', nightDays: [5, 1, 3, 1], model: 'gpt-6.1-terra', effort: 'high', keepAwake: false })
    expect(parseShiftSettings(raw)).toEqual({ nightTime: '23:30', nightDays: [1, 3, 5], model: 'gpt-6.1-terra', effort: 'high', keepAwake: false })
  })

  it('takes the default for nothing stored, for what is not JSON, and for a stored value that is not an object', () => {
    for (const raw of [null, '{not json', '"text"', '[1,2]', 'null']) expect(parseShiftSettings(raw)).toEqual(DEFAULT_SHIFT_SETTINGS)
  })

  it('takes each missing or invalid field from the default, keeping the valid ones', () => {
    expect(parseShiftSettings(JSON.stringify({ nightTime: '25:00', nightDays: [1, 7], model: '', effort: 'x'.repeat(51), keepAwake: 'yes' }))).toEqual(DEFAULT_SHIFT_SETTINGS)
    expect(parseShiftSettings(JSON.stringify({ nightDays: [], model: 'x'.repeat(201) }))).toEqual({ ...DEFAULT_SHIFT_SETTINGS, nightDays: [] })
    expect(parseShiftSettings(JSON.stringify({ nightDays: [2.5] })).nightDays).toEqual(DEFAULT_SHIFT_SETTINGS.nightDays)
  })

  it('hands out a copy of the default days, never the default itself', () => {
    parseShiftSettings(null).nightDays.push(9)
    expect(DEFAULT_SHIFT_SETTINGS.nightDays).toEqual([0, 1, 2, 3, 4, 5, 6])
  })
})

describe('nextNightStart', () => {
  // Thursday 2026-12-10, 15:00 in Chicago (21:00 UTC).
  const THU_3PM = Date.UTC(2026, 11, 10, 21)
  const chicago = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour + 6, minute)

  it("is the next night time on a day that is on, in the schedule's timezone", () => {
    expect(nextNightStart({ nightTime: '01:00', nightDays: [0, 1, 2, 3, 4, 5, 6] }, 'America/Chicago', THU_3PM)).toBe(chicago(11, 1))
    expect(nextNightStart({ nightTime: '22:30', nightDays: [4] }, 'America/Chicago', THU_3PM)).toBe(chicago(10, 22, 30))
    // Weekdays only from Friday afternoon: Monday.
    expect(nextNightStart({ nightTime: '01:00', nightDays: [1, 2, 3, 4, 5] }, 'America/Chicago', chicago(11, 15))).toBe(chicago(14, 1))
  })

  it('is strictly after `from`: at the start itself, the next one', () => {
    expect(nextNightStart({ nightTime: '01:00', nightDays: [0, 1, 2, 3, 4, 5, 6] }, 'America/Chicago', chicago(11, 1))).toBe(chicago(12, 1))
  })

  it('is null with no day on', () => {
    expect(nextNightStart({ nightTime: '01:00', nightDays: [] }, 'America/Chicago', THU_3PM)).toBeNull()
  })
})

describe('nightWords', () => {
  it('says the time and the days', () => {
    expect(nightWords({ nightTime: '01:00', nightDays: [0, 1, 2, 3, 4, 5, 6] })).toBe('1:00 AM, every day')
    expect(nightWords({ nightTime: '00:05', nightDays: [1, 2, 3, 4, 5] })).toBe('12:05 AM, Mon–Fri')
    expect(nightWords({ nightTime: '13:30', nightDays: [0, 2] })).toBe('1:30 PM, Sun, Tue')
    expect(nightWords({ nightTime: '12:00', nightDays: [1, 2, 4] })).toBe('12:00 PM, Mon, Tue, Thu')
    expect(nightWords({ nightTime: '01:00', nightDays: [] })).toBe('Off')
  })
})

describe('shiftModel', () => {
  const settings = { model: 'gpt-6.1-terra', effort: 'high' }

  it("is the item's own model and effort when it has one, its effort as stored", () => {
    expect(shiftModel({ model: 'claude-opus-5-5', effort: 'max' }, settings)).toEqual({ model: 'claude-opus-5-5', effort: 'max' })
    expect(shiftModel({ model: 'claude-opus-5-5', effort: null }, settings)).toEqual({ model: 'claude-opus-5-5', effort: null })
  })

  it('is the shift model from Settings for an item without one, and null when that is the default too', () => {
    expect(shiftModel({ model: null, effort: null }, settings)).toEqual({ model: 'gpt-6.1-terra', effort: 'high' })
    expect(shiftModel({ model: null, effort: null }, { model: null, effort: null })).toBeNull()
  })
})

describe('shiftStartingChoice', () => {
  const fallback = (): AgentChoice => ({ provider: 'codex', model: 'default-model', effort: null, fast: false })
  const off = { model: null, effort: null }

  it('starts on the item’s own model, else the shift model, else the default', () => {
    expect(shiftStartingChoice({ model: 'claude-opus-5-5', effort: 'high' }, { model: 'claude-haiku-5-5', effort: null }, fallback)).toMatchObject({
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
    })
    expect(shiftStartingChoice(off, { model: 'claude-haiku-5-5', effort: 'low' }, fallback)).toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' })
    expect(shiftStartingChoice(off, off, fallback)).toEqual(fallback())
  })

  it('fails an item whose own model is no longer offered, and starts the default for a shift model no longer offered', () => {
    expect(() => shiftStartingChoice({ model: 'gone-model', effort: null }, off, fallback)).toThrow('gone-model is no longer offered')
    // Its own model is what it was given, so the shift model never stands in for it.
    expect(() => shiftStartingChoice({ model: 'gone-model', effort: null }, { model: 'claude-haiku-5-5', effort: null }, fallback)).toThrow('gone-model is no longer offered')
    expect(shiftStartingChoice(off, { model: 'gone-model', effort: null }, fallback)).toEqual(fallback())
  })

  it('refuses Copilot as the item, shift, or default provider', () => {
    const copilot = { model: 'copilot-default', effort: null }
    const interactiveDefault = (): AgentChoice => ({ ...copilot, provider: 'copilot', fast: false })
    expect(() => shiftStartingChoice(copilot, off, fallback)).toThrow(/supports Shifts/)
    expect(() => shiftStartingChoice(off, copilot, fallback)).toThrow(/supports Shifts/)
    expect(() => shiftStartingChoice(off, off, interactiveDefault)).toThrow(/supports Shifts/)
    expect(shiftStartingChoice({ model: 'claude-haiku-5-5', effort: null }, off, interactiveDefault).provider).toBe('claude')
  })
})
