// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dbPath } from '../../../src/main/paths'
import { answerMcpWith } from '../../../src/main/sessionTools/mcp'
import {
  ASK_TOOL,
  CHECKPOINT_TOOL,
  NO_TOOLS_SPEC,
  SHIFT_INSTRUCTIONS,
  SHIFT_TOOL_NAMES,
  shiftReporter,
  shiftToolsSpec,
  SUBMIT_TOOL,
  type ShiftReporter,
} from '../../../src/main/shifts/tools'
import { openDb } from '../../../src/main/store/db'
import { answerDecision, bindAttemptRun, cancelShift, createAttempt, createShift, endAttempt, getShift, moveItem, setItemRun } from '../../../src/main/store/shifts'
import { SHIFT_NOTE_CHARS } from '../../../src/shared/shifts'

// The worker's reporting tools on a real database, its shift, item and attempt made the way the dispatcher makes them.

const RUN = 'run-1'
const CAP = 'Cap_-0123456789abcdefghijklmnopqrstuvwxyzAB'
const ENDED = 'This shift attempt has ended; end your turn'
const STOPPED = 'The shift was stopped; end your turn'
const REVISED = 'The brief was revised since this attempt started; end your turn'
const NOT_RUNNING = 'Orbit is not taking reports for this item now; end your turn'
const ASKED = 'Recorded for the engineer. Do not choose it yourself: finish any work that does not depend on it, then end your turn. Orbit resumes this session with their answer.'
const SUBMITTED = 'Recorded. End your turn now: Orbit runs the confirmed check on your files as they are.'

let home: string
let db: DatabaseSync
let reported: string[]
/** The reports that said the item's board card changed (only a decision does). */
let cardChanges: string[]
let report: ShiftReporter
let shiftId: string
let itemId: string
let attemptId: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-shift-tools-'))
  process.env['ORBIT_HOME'] = home
  db = openDb(dbPath())
  reported = []
  cardChanges = []
  report = shiftReporter(db, (id, cardChanged) => {
    reported.push(id)
    if (cardChanged) cardChanges.push(id)
  })
  const made = createShift(db, {
    title: 'Exports',
    preset: 'away',
    timezone: 'UTC',
    startsAt: 1_000,
    stopStartingAt: 3_600_000,
    keepAwake: false,
    sourceRef: null,
    sourceRunId: null,
    brief: { outcome: 'Fix the export rows', context: '', reserved: [], check: 'sh check.sh', pinned: [] },
    items: [{ outcome: 'Fix the export rows', sourceFolder: '/repo', model: 'gpt-6.1-terra', effort: null }],
  })
  shiftId = made.shiftId
  itemId = made.itemIds[0]!
  // As dispatch does: running first, then the attempt, then the run it is bound to.
  expect(moveItem(db, itemId, ['queued'], 'running')).toBe(true)
  attemptId = createAttempt(db, { itemId, briefRevision: 1, capability: CAP, scratch: '/tmp/orbit-shift-000000000000' })
  bindAttemptRun(db, attemptId, RUN)
  setItemRun(db, itemId, RUN)
})

afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(home, { recursive: true, force: true })
})

/** One reporting call; what it answered, or `refused: <why>`. */
async function call(tool: string, args: Record<string, unknown>, run = RUN, cap = CAP): Promise<string> {
  const running = report(run, cap, tool, args)
  if (running === null) throw new Error(`${tool} is not a reporting tool`)
  return running.then(
    (answer) => answer,
    (err: Error) => `refused: ${err.message}`,
  )
}

const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
const reportRows = () => db.prepare('SELECT attempt_id, item_id, kind, body FROM shift_reports ORDER BY rowid').all()
const item = () => getShift(db, shiftId)!.items[0]!
const reviseBrief = () => db.prepare('UPDATE shifts SET brief_revision = brief_revision + 1 WHERE id = ?').run(shiftId)

describe('the reporter refuses, each check before the next and before the arguments', () => {
  // Each case breaks its own condition and every later one, and sends arguments that would fail validation: the
  // refusal it gets is its own, so the order is the one the reporter promises. Nothing is recorded or announced.
  afterEach(() => {
    expect(count('shift_reports')).toBe(0)
    expect(count('shift_decisions')).toBe(0)
    expect(reported).toEqual([])
  })
  const breakFrom = (step: 'cancelled' | 'revised' | 'phase') => {
    if (step === 'cancelled') expect(cancelShift(db, shiftId)).toBe(true)
    if (step === 'cancelled' || step === 'revised') reviseBrief()
    expect(moveItem(db, itemId, ['running'], 'needs_decision')).toBe(true)
  }

  it('an unknown capability, or this one sent for another run, is an attempt that ended', async () => {
    breakFrom('cancelled')
    expect(await call(CHECKPOINT_TOOL, {}, RUN, 'X'.repeat(43))).toBe(`refused: ${ENDED}`)
    expect(await call(SUBMIT_TOOL, {}, 'run-2', CAP)).toBe(`refused: ${ENDED}`)
  })

  it('an attempt that ended (its worker stopped or taken over)', async () => {
    endAttempt(db, attemptId)
    breakFrom('cancelled')
    expect(await call(ASK_TOOL, {}, RUN, CAP)).toBe(`refused: ${ENDED}`)
  })

  it('a stopped shift', async () => {
    breakFrom('cancelled')
    expect(await call(CHECKPOINT_TOOL, {})).toBe(`refused: ${STOPPED}`)
  })

  it('a brief revised since the attempt started', async () => {
    breakFrom('revised')
    expect(await call(SUBMIT_TOOL, {})).toBe(`refused: ${REVISED}`)
  })

  it('an item Orbit is not running', async () => {
    breakFrom('phase')
    expect(await call(ASK_TOOL, {})).toBe(`refused: ${NOT_RUNNING}`)
  })
})

describe('the reporter checks its arguments', () => {
  it('refuses a missing, blank or non-text argument, naming it, and records nothing', async () => {
    expect(await call(CHECKPOINT_TOOL, {})).toBe('refused: note is required')
    expect(await call(CHECKPOINT_TOOL, { note: ' \n\t ' })).toBe('refused: note is required')
    expect(await call(CHECKPOINT_TOOL, { note: 7 })).toBe('refused: note is required')
    expect(await call(SUBMIT_TOOL, { note: 'wrong key' })).toBe('refused: summary is required')
    expect(await call(ASK_TOOL, {})).toBe('refused: question is required')
    expect(await call(ASK_TOOL, { question: 'Q?', consequence: 'C' })).toBe('refused: recommended is required')
    expect(await call(ASK_TOOL, { question: 'Q?', recommended: 'A' })).toBe('refused: consequence is required')
    expect(count('shift_reports')).toBe(0)
    expect(count('shift_decisions')).toBe(0)
    expect(reported).toEqual([])
  })

  it(`refuses an argument longer than ${SHIFT_NOTE_CHARS} characters, and takes one exactly that long`, async () => {
    expect(await call(CHECKPOINT_TOOL, { note: 'x'.repeat(SHIFT_NOTE_CHARS + 1) })).toBe(`refused: note is longer than ${SHIFT_NOTE_CHARS} characters`)
    expect(await call(ASK_TOOL, { question: 'Q?', recommended: 'r'.repeat(SHIFT_NOTE_CHARS + 1), consequence: 'C' })).toBe(
      `refused: recommended is longer than ${SHIFT_NOTE_CHARS} characters`,
    )
    expect(count('shift_reports')).toBe(0)
    expect(count('shift_decisions')).toBe(0)
    expect(await call(CHECKPOINT_TOOL, { note: 'x'.repeat(SHIFT_NOTE_CHARS) })).toBe('Recorded.')
    expect(count('shift_reports')).toBe(1)
  })

  it('takes a call with extra properties but records only its own fields, trimmed', async () => {
    expect(await call(CHECKPOINT_TOOL, { note: '  Halfway there  ', mood: 'great', item: 'another-item' })).toBe('Recorded.')
    expect(reportRows()).toEqual([{ attempt_id: attemptId, item_id: itemId, kind: 'checkpoint', body: '{"note":"Halfway there"}' }])
  })

  it('answers null for a tool that is not a reporting tool, touching nothing', () => {
    expect(report(RUN, CAP, 'start_side_session', { prompt: 'x' })).toBeNull()
    expect(report(RUN, CAP, undefined, {})).toBeNull()
    expect(reported).toEqual([])
  })
})

describe('what the reporter records', () => {
  it('a checkpoint shows on the item and tells Orbit which item changed, not its card', async () => {
    expect(await call(CHECKPOINT_TOOL, { note: 'Found the filter' })).toBe('Recorded.')
    expect(item().checkpoints.map((c) => c.note)).toEqual(['Found the filter'])
    expect(reported).toEqual([itemId])
    expect(cardChanges).toEqual([])
  })

  it('ask_decision creates an open decision for the item, bound to the attempt and its brief revision', async () => {
    expect(await call(ASK_TOOL, { question: 'Include archived customers?', recommended: 'No', consequence: 'Exports stay as they are' })).toBe(ASKED)
    expect(item().decisions).toEqual([
      {
        id: expect.any(String),
        itemId,
        question: 'Include archived customers?',
        recommended: 'No',
        consequence: 'Exports stay as they are',
        answer: null,
        answeredAt: null,
        createdAt: expect.any(String),
      },
    ])
    expect(db.prepare('SELECT attempt_id, brief_revision FROM shift_decisions').all()).toEqual([{ attempt_id: attemptId, brief_revision: 1 }])
    expect(reported).toEqual([itemId])
    // A decision raises the worker's card to Needs you: its board link changed.
    expect(cardChanges).toEqual([itemId])
  })

  it('submit_result becomes the item summary, the latest submission winning', async () => {
    expect(item().summary).toBeNull()
    expect(await call(SUBMIT_TOOL, { summary: 'Fixed the rows' })).toBe(SUBMITTED)
    expect(item().summary).toBe('Fixed the rows')
    expect(await call(SUBMIT_TOOL, { summary: 'Fixed the rows and the header' })).toBe(SUBMITTED)
    expect(item().summary).toBe('Fixed the rows and the header')
    expect(reported).toEqual([itemId, itemId])
    expect(cardChanges).toEqual([])
  })
})

describe('the reporter records each report once', () => {
  it('the same call twice records once; the same text after trimming is the same call', async () => {
    expect(await call(CHECKPOINT_TOOL, { note: 'Halfway' })).toBe('Recorded.')
    expect(await call(CHECKPOINT_TOOL, { note: 'Halfway' })).toBe('Recorded.')
    expect(await call(CHECKPOINT_TOOL, { note: '  Halfway ' })).toBe('Recorded.')
    expect(reportRows()).toEqual([{ attempt_id: attemptId, item_id: itemId, kind: 'checkpoint', body: '{"note":"Halfway"}' }])
    expect(await call(ASK_TOOL, { question: 'Q?', recommended: 'A', consequence: 'C' })).toBe(ASKED)
    expect(await call(ASK_TOOL, { question: 'Q?', recommended: 'A', consequence: 'C' })).toBe(ASKED)
    expect(count('shift_decisions')).toBe(1)
  })

  it('the same decision asked again after it was answered, in the same attempt, is a new open decision', async () => {
    const ask = { question: 'Q?', recommended: 'A', consequence: 'C' }
    expect(await call(ASK_TOOL, ask)).toBe(ASKED)
    // A relay retry while it is open records nothing new.
    expect(await call(ASK_TOOL, ask)).toBe(ASKED)
    expect(item().decisions).toHaveLength(1)
    expect(answerDecision(db, item().decisions[0]!.id, 'Yes')).toBe(true)
    // Resumed with the answer, the worker asks the same again: the engineer gets it as a new decision.
    expect(await call(ASK_TOOL, ask)).toBe(ASKED)
    expect(item().decisions.map((d) => d.answer)).toEqual(['Yes', null])
    expect(await call(ASK_TOOL, ask)).toBe(ASKED)
    expect(item().decisions).toHaveLength(2)
  })

  it('a different body, or the same body in a later attempt, is a new report', async () => {
    await call(CHECKPOINT_TOOL, { note: 'Halfway' })
    await call(CHECKPOINT_TOOL, { note: 'Almost' })
    endAttempt(db, attemptId)
    const later = createAttempt(db, { itemId, briefRevision: 1, capability: 'L'.repeat(43), scratch: '/tmp/orbit-shift-111111111111' })
    bindAttemptRun(db, later, RUN)
    expect(await call(CHECKPOINT_TOOL, { note: 'Halfway' }, RUN, 'L'.repeat(43))).toBe('Recorded.')
    expect(reportRows()).toEqual([
      { attempt_id: attemptId, item_id: itemId, kind: 'checkpoint', body: '{"note":"Halfway"}' },
      { attempt_id: attemptId, item_id: itemId, kind: 'checkpoint', body: '{"note":"Almost"}' },
      { attempt_id: later, item_id: itemId, kind: 'checkpoint', body: '{"note":"Halfway"}' },
    ])
  })
})

describe('shiftToolsSpec', () => {
  it('is the orbit_shift server listing the three reporting tools, each closed to other arguments', () => {
    const spec = shiftToolsSpec(RUN, CAP, report)
    expect(spec.name).toBe('orbit_shift')
    expect(spec.instructions).toBe(SHIFT_INSTRUCTIONS)
    expect(SHIFT_TOOL_NAMES).toEqual(['checkpoint', 'ask_decision', 'submit_result'])
    const schemas = spec.tools.map((t) => {
      const { name, inputSchema } = t as { name: string; inputSchema: { required: string[]; additionalProperties: boolean; properties: Record<string, { maxLength: number }> } }
      return [name, inputSchema.required, inputSchema.additionalProperties, Object.values(inputSchema.properties).map((p) => p.maxLength)]
    })
    expect(schemas).toEqual([
      ['checkpoint', ['note'], false, [SHIFT_NOTE_CHARS]],
      ['ask_decision', ['question', 'recommended', 'consequence'], false, [SHIFT_NOTE_CHARS, SHIFT_NOTE_CHARS, SHIFT_NOTE_CHARS]],
      ['submit_result', ['summary'], false, [SHIFT_NOTE_CHARS]],
    ])
  })

  it('calls the reporter with its own run and capability', async () => {
    expect(await shiftToolsSpec(RUN, CAP, report).call(CHECKPOINT_TOOL, { note: 'Via the spec' }, undefined)).toBe('Recorded.')
    await expect(shiftToolsSpec('run-2', CAP, report).call(CHECKPOINT_TOOL, { note: 'Wrong run' }, undefined)).rejects.toThrow(ENDED)
    expect(item().checkpoints.map((c) => c.note)).toEqual(['Via the spec'])
  })

  it('before a reporter is bound, a reporting call says Orbit is still starting; any other tool is not its own', async () => {
    const spec = shiftToolsSpec(RUN, CAP, null)
    for (const tool of SHIFT_TOOL_NAMES) await expect(spec.call(tool, { note: 'x' }, undefined)).rejects.toThrow(/^Orbit is still starting; try again in a moment$/)
    expect(spec.call('start_side_session', {}, undefined)).toBeNull()
    expect(count('shift_reports')).toBe(0)
  })
})

describe('NO_TOOLS_SPEC', () => {
  it('lists nothing and refuses every call, a session tool and a reporting tool alike', async () => {
    expect(NO_TOOLS_SPEC).toMatchObject({ name: 'orbit', instructions: '', tools: [] })
    for (const tool of ['start_side_session', 'send_to_session', CHECKPOINT_TOOL, 'anything']) {
      await expect(NO_TOOLS_SPEC.call(tool, {}, undefined)).rejects.toThrow(/^A shift worker has only its reporting tools$/)
    }
  })

  it('answers MCP with an empty tool list and an error result the model reads', async () => {
    expect(await answerMcpWith(NO_TOOLS_SPEC, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, '1.0.0')).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
    expect(await answerMcpWith(NO_TOOLS_SPEC, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'start_side_session', arguments: { prompt: 'x' } } }, '1.0.0')).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'A shift worker has only its reporting tools' }], isError: true },
    })
  })
})
