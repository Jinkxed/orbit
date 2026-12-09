import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseFileLines } from '../../../shared/attachments'
import { trimmedText } from '../../../shared/guards'
import { PROVIDER_EFFORTS } from '../../../shared/models'
import { latestHeadline } from '../../../shared/text'
import { sessionStep, thoughtStep, type ThreadToolCall } from '../../../shared/thread'
import { firstTargetString, TOOL_TARGET_KEYS } from '../../../shared/toolTarget'
import type { SessionStep } from '../../../shared/types'
import { isMissing } from '../../fsErrors'
import { parseJsonObject } from '../../jsonl'
import { isoAt, oneLine, readTailLines, type RecordLine } from '../../outside/thread/tail'
import { SESSION_ID_RE } from '../claude/history'
import type { ProviderHistory, ProviderHistoryTurn } from '../types'

/** Where the Antigravity CLI keeps its data (sessions, settings, logs). */
export const AGY_HOME = join(homedir(), '.gemini', 'antigravity-cli')

/**
 * The session's step-per-line JSONL record, as agy writes it. agy keeps two beside each other: `transcript.jsonl` cuts
 * any field over 4 KB to its first and last 2 KB around a `<truncated N bytes>` note (a long prompt or answer
 * included) and JSON-encodes tool arguments again; `transcript_full.jsonl` keeps every field whole, arguments as
 * plain values. Only the full one can match a long prompt or recover a long answer.
 */
/** The folder agy keeps one folder per session in. */
export const geminiBrainDir = (home: string = AGY_HOME): string => join(home, 'brain')

export function geminiRecordPath(nativeRef: string, home: string = AGY_HOME): string {
  return join(geminiBrainDir(home), nativeRef, '.system_generated', 'logs', 'transcript_full.jsonl')
}

/** The session's record path when it exists; null when it does not (or the ref could never name one). */
export async function existingGeminiRecord(nativeRef: string, home: string = AGY_HOME): Promise<string | null> {
  if (!SESSION_ID_RE.test(nativeRef)) return null
  const path = geminiRecordPath(nativeRef, home)
  try {
    await stat(path)
    return path
  } catch (err) {
    if (isMissing(err)) return null
    throw err
  }
}

/** One step of the record. `type` is USER_INPUT, PLANNER_RESPONSE, GENERIC (a tool's output), SYSTEM_MESSAGE, ERROR_MESSAGE. */
interface GeminiStep {
  step_index?: unknown
  source?: unknown
  type?: unknown
  status?: unknown
  created_at?: unknown
  content?: unknown
  model?: unknown
  /** The model's thinking as agy records it: a summary in sections, each a bold heading and a paragraph. */
  thinking?: unknown
  tool_calls?: unknown
  error?: unknown
  /** The files the person attached to a USER_INPUT step, as agy saved them: `[{mime_type, uri}]`. */
  media?: unknown
}

/** A file attached to a prompt: its media type and the path agy saved it at. */
export interface GeminiMedia {
  mediaType: string
  uri: string
}

/** The files a step's `media` lists, in order; entries without a string type and path are skipped. */
export const stepMedia = (step: GeminiStep): GeminiMedia[] =>
  (Array.isArray(step.media) ? (step.media as { mime_type?: unknown; uri?: unknown }[]) : []).flatMap((m) =>
    typeof m?.mime_type === 'string' && typeof m.uri === 'string' ? [{ mediaType: m.mime_type, uri: m.uri }] : [],
  )

/** A tool call a PLANNER_RESPONSE step makes: its ACP tool name (write_file, run_command, ...) and its arguments. */
export interface GeminiToolCall {
  name: string
  args: Record<string, unknown>
}

/** The step a record line holds, or null for a line that is not one (torn by a write in progress, say). */
export const parseStep = (line: RecordLine): GeminiStep | null => parseJsonObject<GeminiStep>(line.text)

const USER_REQUEST_OPEN = '<USER_REQUEST>'
const USER_REQUEST_CLOSE = '</USER_REQUEST>'
/** The blocks agy adds around a prompt (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, ...), each on its own lines. */
const METADATA_BLOCK_RE = /<([A-Z][A-Z_]*)>[\s\S]*?<\/\1>/g

/**
 * The text the person sent, out of a USER_INPUT step's content: what `<USER_REQUEST>` wraps (agy puts it on lines of
 * its own), without the metadata blocks agy adds (the local time, settings changes, uploaded image paths). Content with
 * no wrapper reads as itself minus any such blocks. Null when the step holds no text content.
 */
export function userRequestText(content: unknown): string | null {
  if (typeof content !== 'string') return null
  const open = content.indexOf(USER_REQUEST_OPEN)
  const close = content.lastIndexOf(USER_REQUEST_CLOSE)
  if (open === -1 || close < open) return content.replace(METADATA_BLOCK_RE, '').trim()
  return content
    .slice(open + USER_REQUEST_OPEN.length, close)
    .replace(/^\r?\n/, '')
    .replace(/\r?\n$/, '')
}

/**
 * What the person typed, out of a USER_INPUT step's content (userRequestText), without the block of file lines Orbit
 * sends ahead of it; and the names of those files.
 */
export const userRequestParts = (content: unknown): { text: string; files: string[] } => parseFileLines(userRequestText(content) ?? '', 'start')

/** The tool calls a step makes, in order; empty when it makes none. */
export function toolCallsOf(step: GeminiStep): GeminiToolCall[] {
  if (!Array.isArray(step.tool_calls)) return []
  return (step.tool_calls as { name?: unknown; args?: unknown }[]).flatMap((c) =>
    c && typeof c.name === 'string' && c.name
      ? [{ name: c.name, args: c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {} }]
      : [],
  )
}

/**
 * Argument keys that name what a Gemini tool call acts on: run_command's command line, the file tools' path (as agy's
 * ACP tools name them), the lower-case keys other tools may use, then run_command's own one-line description.
 */
const GEMINI_TARGET_KEYS = ['CommandLine', 'Path', ...TOOL_TARGET_KEYS, 'toolSummary']

/** A Gemini tool call as the thread shows it: its ACP tool name and its target on one line. */
export const geminiToolCall = (call: GeminiToolCall): ThreadToolCall => ({ name: call.name, summary: oneLine(firstTargetString(call.args, GEMINI_TARGET_KEYS)) })

/** A PLANNER_RESPONSE step's text to the person, trimmed; null when it has none. */
export function responseText(step: GeminiStep): string | null {
  return trimmedText(step.content)
}

/** A PLANNER_RESPONSE's thinking, trimmed; null when it has none. */
export function thinkingText(step: GeminiStep): string | null {
  return trimmedText(step.thinking)
}

/**
 * The text a PLANNER_RESPONSE shows in the thread: its own text (`text`, its responseText), else its thinking when it
 * calls tools (`calls`, its toolCallsOf). Gemini narrates its work in its thinking, where Claude and Codex write a line
 * of text, so the thread reads the same whichever agent ran it. Null when it shows none.
 */
export const shownText = (step: GeminiStep, calls: readonly GeminiToolCall[], text: string | null): string | null =>
  text ?? (calls.length > 0 ? thinkingText(step) : null)

/** agy records the model with its thinking level (`gemini-4-hydrogen-high`); Orbit's catalog names it without. */
export const AGY_EFFORTS = [...PROVIDER_EFFORTS.gemini, 'max']
export const THOUGHT_LEVEL_SUFFIX = new RegExp(`-(${AGY_EFFORTS.join('|')})$`)

/** At most this much of the record's end is read for its history at first. */
export const GEMINI_TAIL_BYTES = 4 * 1024 * 1024
/** When the last turn's prompt lies before that, this much of the end is read instead, once. */
const GEMINI_PROMPT_SCAN_BYTES = 32 * 1024 * 1024

/** A turn as it is built: the turn, and the time of its newest step. */
interface OpenTurn {
  turn: ProviderHistoryTurn
  lastAt: string | null
}

/**
 * The record's steps as turns, oldest first. A USER_INPUT starts a turn; steps before the first one (a window that
 * starts mid-turn) make a turn whose prompt is unknown. A turn is completed when its newest model step is a
 * PLANNER_RESPONSE with text and no tool calls (that text is its answer); failed when its newest step is an
 * ERROR_MESSAGE (agy records each failed API attempt, and a retry that then succeeds writes on, reopening the turn);
 * otherwise still running, or interrupted once a later prompt follows it. agy writes nothing when a turn is cancelled,
 * so a cancelled last turn reads as in progress.
 */
function parseSteps(lines: RecordLine[]): {
  turns: ProviderHistoryTurn[]
  /** The window starts inside a turn: its first turn's prompt lies before it. */
  headless: boolean
  firstAt: string | null
  lastActivityAt: string | null
  model: string | null
  /** The last turn's latest step, while it is in progress, with what its newest thinking is about (SessionStep.thought). */
  step: SessionStep | null
} {
  const turns: OpenTurn[] = []
  let firstAt: string | null = null
  let lastActivityAt: string | null = null
  let model: string | null = null
  let promptedFirst = false
  /** The newest turn's latest step: its newest PLANNER_RESPONSE's last tool call, else its text. */
  let latest: SessionStep | null = null
  /** The newest turn's newest thinking, as a headline, while no text the thread shows came after it. */
  let thought: string | null = null
  const current = (at: string | null): OpenTurn => {
    if (!turns.length) turns.push({ turn: { userText: null, status: 'in_progress', assistantFinal: null, startedAt: at, endedAt: null }, lastAt: null })
    return turns.at(-1)!
  }
  for (const line of lines) {
    const step = parseStep(line)
    if (!step) continue
    const at = isoAt(step.created_at)
    if (at) {
      firstAt ??= at
      if (lastActivityAt === null || Date.parse(at) >= Date.parse(lastActivityAt)) lastActivityAt = at
    }
    if (step.type === 'USER_INPUT') {
      if (!turns.length) promptedFirst = true
      const previous = turns.at(-1)
      if (previous?.turn.status === 'in_progress') Object.assign(previous.turn, { status: 'interrupted', endedAt: previous.lastAt })
      turns.push({
        turn: { userText: typeof step.content === 'string' ? userRequestParts(step.content).text : null, status: 'in_progress', assistantFinal: null, startedAt: at, endedAt: null },
        lastAt: at,
      })
      latest = null
      thought = null
      continue
    }
    const open = current(at)
    if (at) open.lastAt = at
    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.model === 'string' && step.model) model = step.model.replace(THOUGHT_LEVEL_SUFFIX, '')
      const calls = toolCallsOf(step)
      const text = responseText(step)
      const call = calls.at(-1)
      latest = sessionStep(call && geminiToolCall(call), text) ?? latest
      // Thinking the thread shows as the step's text (shownText) is not said again as a thought, and any text it shows
      // is newer than the thinking before it. A tool call alone leaves the thought standing.
      thought = shownText(step, calls, text) === null ? (latestHeadline(thinkingText(step)) ?? thought) : null
      if (text !== null && calls.length === 0) Object.assign(open.turn, { status: 'completed', assistantFinal: text, endedAt: at })
      else Object.assign(open.turn, { status: 'in_progress', assistantFinal: null, endedAt: null })
    } else if (step.type === 'ERROR_MESSAGE') {
      Object.assign(open.turn, { status: 'failed', assistantFinal: null, endedAt: at })
    }
  }
  const step = turns.at(-1)?.turn.status === 'in_progress' ? thoughtStep(latest, thought) : null
  return { turns: turns.map((t) => t.turn), headless: turns.length > 0 && !promptedFirst, firstAt, lastActivityAt, model, step }
}

/**
 * Read-only: the session's own record, for recovery after a restart (ProviderAdapter.readHistory semantics): null when
 * no record exists; throws when one exists but cannot be read. Only the record's last GEMINI_TAIL_BYTES are read; when
 * the last turn's prompt lies before them, the last GEMINI_PROMPT_SCAN_BYTES are read instead. A
 * torn last line (a step being written) is skipped. Times are whole seconds. While the last turn runs, its latest step
 * (its newest tool call, else its text) rides along.
 */
export async function readGeminiHistory(nativeRef: string, home: string = AGY_HOME): Promise<ProviderHistory | null> {
  if (!SESSION_ID_RE.test(nativeRef)) return null
  const path = geminiRecordPath(nativeRef, home)
  let window = GEMINI_TAIL_BYTES
  for (;;) {
    const tail = await readTailLines(path, window)
    if (!tail) return null
    const { turns, headless, firstAt, lastActivityAt, model, step } = parseSteps(tail.lines)
    // No whole step in the window (one step over it), or only the end of a turn whose prompt lies before it.
    const promptMissing = turns.length === 0 || (turns.length === 1 && headless)
    if (tail.truncated && promptMissing && window < GEMINI_PROMPT_SCAN_BYTES) {
      window = GEMINI_PROMPT_SCAN_BYTES
      continue
    }
    return {
      turns,
      lastActivityAt,
      precision: 's',
      // The session's start is known only when the window holds the whole record.
      startedAt: tail.truncated ? null : firstAt,
      ...(model ? { model } : {}),
      ...(step ? { step } : {}),
    }
  }
}
