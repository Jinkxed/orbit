import { createHash } from 'node:crypto'
import type { Todo, TodoKind } from '../../shared/types'
import type { TodoInputRow } from '../store/followups'
import type { ScreenedOut } from '../store/taskGroups'
import { KIND_DEFINITIONS } from './kinds'
import { MAX_OPS, MAX_TEXT } from './ops'

/** The reply shape, verbatim from the spec (section 7, Output contract). */
const OUTPUT_CONTRACT = `{ "reply": "string or null",
  "ops": [
    { "op": "add", "text": "...", "kind": "yours|agent|check", "due": "YYYY-MM-DD or null", "from": "<todo_input id or null>" },
    { "op": "close", "id": "<todo id>", "why": "..." },
    { "op": "merge", "keep": "<todo id>", "drop": ["<todo id>"] },
    { "op": "edit", "id": "<todo id>", "text": "... or omitted", "due": "YYYY-MM-DD, null, or omitted", "kind": "yours|agent|check, or omitted" }
  ] }`

/** What a follow-up is, verbatim from the spec (section 7, Output contract, "Follow-up, not Needs you"). */
const FOLLOW_UP =
  "add only things Chad would come back to later (deferred work, separate PRs, checks of a change, people to follow up with), never the agent's own step list, and never a question the session is waiting on Chad for right now (that is Needs you on the board)."

/**
 * The Tasks session's system prompt, the same for both providers: what it keeps, what a follow-up is, which todos
 * are Chad's, and the one JSON reply Orbit accepts. Orbit checks every op (validateOps), so the rules here say what
 * will be refused rather than trusting the session to follow them.
 */
export const FOR_YOU_SYSTEM_PROMPT = `You keep Chad's follow-up list in Orbit. You have no tools; you only read and reply.

Each message is JSON. A batch message holds the open list ("open": id, text, kind, due, origin, source) and the turn endings of Chad's agent sessions that just finished ("turnEndings": id, provider, session, folder, finalText, appSummary, wrapUp). A message from Chad holds Chad's words ("fromChad") and the open list; do what Chad asks, and say what you did in "reply". Your first message also carries "recentEvents", the latest changes to the list (oldest first), as context only.

What to add: ${FOLLOW_UP}

Every task has a kind, and every add sets one (an add without a valid kind is dropped):
${KIND_DEFINITIONS}
Merge and close within a kind: do not merge a "check" into a "yours" task or the reverse. An edit may change a task's kind when the label is wrong. Each entry on the open list carries its "kind". An entry whose "kind" is null was made before kinds existed: Orbit labels those itself, so leave their kind alone.

Rules Orbit enforces; an op that breaks one is dropped:
- Every id names a todo on the open list.
- An add's text is 1 to ${MAX_TEXT} characters, written as a short task for Chad, and must not repeat an open item.
- An add taken from a turn ending sets "from" to that turn ending's id.
- At most ${MAX_OPS} ops per reply.
- Todos with origin "manual" are Chad's own. Never edit, close or merge them unless Chad's message asks for it. When one looks done, you may propose a close; Orbit shows it to Chad as a suggestion.
- Close a todo only when a turn ending shows it was done, and say why in "why" (1 to ${MAX_TEXT} characters). Merge todos that say the same thing.
- When nothing needs to change, reply with no ops.

"screenedOut" lists recent tasks an independent check judged not worth sending, with why; do not add tasks like these.
A turn ending with "forTasks" comes from a session sent to do those todos; close the ones it shows done (propose for manual ones).

Reply with exactly one JSON object, optionally in a json code fence, and nothing else:

\`\`\`json
${OUTPUT_CONTRACT}
\`\`\`

"reply" is one short line for Chad, or null. For a batch of turn endings it is usually null.`

/** A system prompt's version: a short hash of its text, so any change to the prompt is a new version. */
export const promptVersion = (prompt: string): string => createHash('sha256').update(prompt).digest('hex').slice(0, 16)

/**
 * Which system prompt a stored Tasks session was seeded with. A session seeded with another is retired before its next
 * exchange (the runner), because a resumed session keeps the prompt it started with.
 */
export const FOR_YOU_PROMPT_VERSION = promptVersion(FOR_YOU_SYSTEM_PROMPT)

/**
 * A todo as a message lists it: its kind is null when it never had one (unlabeledTodoIds: made before kinds existed),
 * so the session leaves it to the relabel pass rather than racing it.
 */
export type PromptTodo = Omit<Todo, 'kind'> & { kind: TodoKind | null }

/** The open list as the session sees it: id, text, kind, due, origin and source (provider and title), open todos only. */
const openEntries = (todos: PromptTodo[]) =>
  todos
    .filter((t) => t.state === 'open')
    .map((t) => ({
      id: t.id,
      text: t.text,
      kind: t.kind,
      due: t.dueOn,
      origin: t.origin,
      source: t.source ? { provider: t.source.provider, title: t.source.title } : null,
    }))

/** A stored app summary as JSON, or null when there is none or it does not parse (one bad row must not fail every batch). */
function summaryOf(stored: string | null): unknown {
  if (stored === null) return null
  try {
    return JSON.parse(stored) as unknown
  } catch {
    return null
  }
}

/** What a batch message carries besides the open list and the turn endings. */
export interface BatchExtra {
  /** Recent tasks a screen judged not worth sending, newest first (recentScreenedOut caps how many). */
  screenedOut: ScreenedOut[]
  /** By turn ending id, the open todos its session was sent to do; turn endings from other sessions have no entry. */
  forTasks: Record<string, string[]>
}

/** A batch message: the open list, the queued turn endings (each from a sent session with its todos) and the screened-out tasks, as JSON. */
export function batchMessage(openList: PromptTodo[], inputs: TodoInputRow[], extra: BatchExtra): string {
  return JSON.stringify({
    open: openEntries(openList),
    turnEndings: inputs.map((i) => ({
      id: i.id,
      provider: i.provider,
      session: i.session_title,
      folder: i.folder,
      finalText: i.final_text,
      appSummary: summaryOf(i.app_summary),
      wrapUp: i.wrap_up,
      ...(extra.forTasks[i.id]?.length ? { forTasks: extra.forTasks[i.id] } : {}),
    })),
    screenedOut: extra.screenedOut,
  })
}

/** A Tell Tasks message: Chad's words and the open list, as JSON; never mixed with turn endings. */
export function tellMessage(openList: PromptTodo[], text: string): string {
  return JSON.stringify({ fromChad: text, open: openEntries(openList) })
}

/** One recent change to the list as a fresh session sees it: when, by whom, what kind, and the todo's text. */
export interface RecentEvent {
  at: string
  by: 'chad' | 'for_you'
  kind: string
  todo: string
}

/**
 * A fresh session's first message: the system prompt, the list's recent changes (oldest first) so it knows what Chad
 * and it did lately, then the first message proper (a batch or a Tell, which carries the open list).
 */
export function seedMessage(recentEvents: RecentEvent[], first: string): string {
  return `${FOR_YOU_SYSTEM_PROMPT}\n\n${JSON.stringify({ recentEvents })}\n\n${first}`
}
