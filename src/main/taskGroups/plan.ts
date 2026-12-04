import { SCREEN_CHUNK } from '../../shared/taskGroups'
import { oneLine } from '../../shared/text'
import { SCREEN_VERDICTS } from '../../shared/types'
import { AGENT_MESSAGE_CHARS, endOf } from '../../shared/untrusted'
import { SCREEN_REASON_MAX } from '../housekeeping/prompts'
import type { ScreenTasksOutput, ScreenTaskVerdict } from '../housekeeping/types'

/** An open task in no group, as group_tasks sees it: `source` and `folder` are its source session's title and folder. */
interface GroupInputTask {
  id: string
  text: string
  auto: boolean
  source: string | null
  folder: string | null
}

/** group_tasks input: the existing groups by name (the model answers `existing` with one) and the tasks. */
export function groupTasksInput(tasks: GroupInputTask[], groups: { id: string; name: string }[]): string {
  return JSON.stringify({ groups: groups.map((g) => g.name), tasks })
}

/** An auto task to screen: its source session's title and folder, and the source turn's text when still kept. */
export interface ScreenInputTask {
  id: string
  text: string
  source: string | null
  folder: string | null
  turn: string | null
}

/** The tasks split into screen_tasks calls of at most SCREEN_CHUNK each, in order. */
export function screenChunks(tasks: ScreenInputTask[]): ScreenInputTask[][] {
  const chunks: ScreenInputTask[][] = []
  for (let i = 0; i < tasks.length; i += SCREEN_CHUNK) chunks.push(tasks.slice(i, i + SCREEN_CHUNK))
  return chunks
}

/**
 * screen_tasks input for one call. Each turn is cut to its last AGENT_MESSAGE_CHARS characters, where conclusions sit,
 * as every housekeeping prompt sees an agent's message.
 */
export function screenTasksInput(tasks: ScreenInputTask[]): string {
  return JSON.stringify({ tasks: tasks.map((t) => ({ ...t, turn: t.turn === null ? null : endOf(t.turn, AGENT_MESSAGE_CHARS) })) })
}

/**
 * The verdicts to store from a screen_tasks answer: one per asked id, the first well-formed one given. A verdict that
 * is malformed (not an object, no string id, an unknown verdict, a blank or non-string reason, a rewrite neither text
 * nor null; a missing rewrite reads as null), names an id not asked, or repeats an id is dropped, so its task reads as having no verdict. The reason is
 * kept as one line of at most SCREEN_REASON_MAX characters, cut by code points (the schema asks for that much, and
 * Gemini does not enforce it). `rewrite` is kept, trimmed, only on needs_detail and only when not blank.
 */
export function acceptVerdicts(out: ScreenTasksOutput, asked: Set<string>): ScreenTaskVerdict[] {
  const seen = new Set<string>()
  const kept: ScreenTaskVerdict[] = []
  for (const v of out.verdicts) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) continue
    const { id, verdict, reason, rewrite } = v as Record<string, unknown>
    if (typeof id !== 'string' || !asked.has(id) || seen.has(id)) continue
    if (!(SCREEN_VERDICTS as readonly unknown[]).includes(verdict) || typeof reason !== 'string' || !reason.trim()) continue
    if (rewrite !== undefined && rewrite !== null && typeof rewrite !== 'string') continue
    seen.add(id)
    kept.push({
      id,
      verdict: verdict as ScreenTaskVerdict['verdict'],
      reason: oneLine(reason, SCREEN_REASON_MAX),
      rewrite: verdict === 'needs_detail' ? rewrite?.trim() || null : null,
    })
  }
  return kept
}
