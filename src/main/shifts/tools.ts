/**
 * A shift worker's only tools: its reporting server (`orbit_shift`), reached through the session tools relay with the
 * worker's attempt capability in every envelope (sessionTools/server.ts). A report records a fact for Orbit to act on;
 * it cannot grant a permission, mark work verified, start a session or reach another item.
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { trimmedText } from '../../shared/guards'
import { SHIFT_NOTE_CHARS } from '../../shared/shifts'
import { SHIFT_TOOLS_SERVER } from '../providers/codex/contained'
import type { McpServerSpec } from '../sessionTools/mcp'
import { addDecision, addReport, answeredDecisionCount, attemptByCapability, getItem, getShiftRecord } from '../store/shifts'

export const CHECKPOINT_TOOL = 'checkpoint'
export const ASK_TOOL = 'ask_decision'
export const SUBMIT_TOOL = 'submit_result'

/** What the worker's model reads about its reporting tools (the server's instructions). */
export const SHIFT_INSTRUCTIONS =
  'Orbit runs this session as a shift worker: an unattended handoff of one outcome, in an isolated copy of the ' +
  'project, while the engineer is away. These are your only tools for reaching Orbit. Call ' +
  `${CHECKPOINT_TOOL} for progress worth keeping. Call ${ASK_TOOL} only for a decision the brief reserves for the ` +
  'engineer: one question, your recommended answer and what follows from it; then finish any work that does not ' +
  `depend on it and end your turn. Call ${SUBMIT_TOOL} once your result is complete, then end your turn. Orbit, not ` +
  'you, runs the confirmed check on your files as they are when your turn ends; you cannot mark your own work verified.'

const note = (description: string) => ({ type: 'string', maxLength: SHIFT_NOTE_CHARS, description })

const TOOLS = [
  {
    name: CHECKPOINT_TOOL,
    title: 'Record a checkpoint',
    description: 'Records a short progress note on this shift item for the engineer: what is done, what is next.',
    inputSchema: { type: 'object', properties: { note: note('The progress note, a sentence or two.') }, required: ['note'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: ASK_TOOL,
    title: 'Ask a reserved decision',
    description:
      'Asks the engineer a decision the brief reserves for them, instead of choosing it. Orbit holds this item until ' +
      'they answer, then resumes this session with the answer. Never use it for an implementation choice within the brief.',
    inputSchema: {
      type: 'object',
      properties: {
        question: note('The decision, as one question.'),
        recommended: note('The answer you recommend.'),
        consequence: note('What follows from each answer, briefly.'),
      },
      required: ['question', 'recommended', 'consequence'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: SUBMIT_TOOL,
    title: 'Submit the result',
    description:
      'Says your result is complete, with a summary of what changed for the engineer. End your turn after it: Orbit ' +
      'then runs the confirmed check on your files exactly as they are.',
    inputSchema: { type: 'object', properties: { summary: note('What changed and why, for the engineer.') }, required: ['summary'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const

/** The names of a worker's tools: the whole allowlist. */
export const SHIFT_TOOL_NAMES: readonly string[] = TOOLS.map((tool) => tool.name)

/** Runs one reporting call of run `runId`, authenticated by `capability`; null for a tool that is not a reporting tool. */
export type ShiftReporter = (runId: string, capability: string, tool: unknown, args: Record<string, unknown>) => Promise<string> | null

/** The reporting server of run `runId` with `capability`; until Orbit binds a reporter its calls say Orbit is starting. */
export const shiftToolsSpec = (runId: string, capability: string, report: ShiftReporter | null): McpServerSpec => ({
  name: SHIFT_TOOLS_SERVER,
  instructions: SHIFT_INSTRUCTIONS,
  tools: TOOLS,
  call: (name, args) =>
    report ? report(runId, capability, name, args) : SHIFT_TOOL_NAMES.includes(name as string) ? Promise.reject(new Error('Orbit is still starting; try again in a moment')) : null,
})

/** A run that is a shift worker's gets this in place of Orbit's session tools: nothing listed, every call refused. */
export const NO_TOOLS_SPEC: McpServerSpec = {
  name: 'orbit',
  instructions: '',
  tools: [],
  call: () => Promise.reject(new Error('A shift worker has only its reporting tools')),
}

/** A required text argument, trimmed, within the note limit; throws with what is wrong. */
function textArg(args: Record<string, unknown>, key: string): string {
  const value = trimmedText(args[key])
  if (value === null) throw new Error(`${key} is required`)
  if (value.length > SHIFT_NOTE_CHARS) throw new Error(`${key} is longer than ${SHIFT_NOTE_CHARS} characters`)
  return value
}

/**
 * The reporter Orbit binds (dispatcher.ts): it derives the item from the capability, never from anything the worker
 * says, refuses an attempt that ended, a stopped shift, a revised brief and an item Orbit is not running, records each
 * report once (a repeated call records nothing new, but a decision asked again after an answer is a new one), and tells
 * `reported` which item changed and whether its board card can have: only a decision changes a card's shift link (it
 * raises the worker's card to Needs you), while a checkpoint or a submission shows on the Shifts page alone.
 */
export function shiftReporter(db: DatabaseSync, reported: (itemId: string, cardChanged: boolean) => void): ShiftReporter {
  return (runId, capability, tool, args) => {
    if (!SHIFT_TOOL_NAMES.includes(tool as string)) return null
    return (async () => {
      const attempt = attemptByCapability(db, runId, capability)
      if (!attempt) throw new Error('This shift attempt has ended; end your turn')
      const item = getItem(db, attempt.itemId)
      const shift = item && getShiftRecord(db, item.shiftId)
      if (!item || !shift || shift.cancelledAt !== null) throw new Error('The shift was stopped; end your turn')
      if (attempt.briefRevision !== shift.briefRevision) throw new Error('The brief was revised since this attempt started; end your turn')
      if (item.phase !== 'running') throw new Error('Orbit is not taking reports for this item now; end your turn')
      const dedupe = (body: object) => createHash('sha256').update(`${attempt.id}\n${String(tool)}\n${JSON.stringify(body)}`).digest('hex')
      let answer: string
      if (tool === ASK_TOOL) {
        const body = { question: textArg(args, 'question'), recommended: textArg(args, 'recommended'), consequence: textArg(args, 'consequence') }
        // The attempt spans answers and resumes: a relay retry of a call still open records nothing new, while the same
        // question asked again after an answer is a new decision, keyed by how many of the attempt's were answered.
        const answered = answeredDecisionCount(db, attempt.id)
        addDecision(db, { itemId: item.id, attemptId: attempt.id, briefRevision: attempt.briefRevision, ...body, dedupe: dedupe({ ...body, answered }) })
        answer =
          'Recorded for the engineer. Do not choose it yourself: finish any work that does not depend on it, then end your ' +
          'turn. Orbit resumes this session with their answer.'
      } else {
        const kind = tool === SUBMIT_TOOL ? 'submit' : 'checkpoint'
        const body = kind === 'submit' ? { summary: textArg(args, 'summary') } : { note: textArg(args, 'note') }
        addReport(db, { attemptId: attempt.id, itemId: item.id, kind, body, dedupe: dedupe(body) })
        answer = kind === 'submit' ? 'Recorded. End your turn now: Orbit runs the confirmed check on your files as they are.' : 'Recorded.'
      }
      reported(item.id, tool === ASK_TOOL)
      return answer
    })()
  }
}
