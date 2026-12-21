/**
 * A plain "yes" or "no" the user types in a session's composer while the session waits on them answers what it waits
 * on, as clicking would (docs/managed-session-actions.md): its managed agent request, the side session starts it
 * proposed, and its tool approvals. Only the user's own composer message reaches here (ipc's continue and reply
 * handlers); agent text and tool output never do. Anything else, or anything a bare yes cannot settle, goes to the
 * session as an ordinary message and leaves the panel as it is.
 */
import type { DatabaseSync } from 'node:sqlite'
import { describePending } from '../shared/pendingPrompt'
import type { AnswerResult, RequestAnswer } from '../shared/types'
import { answerStartProposal, managedRequests, startProposals } from './managedRequests'
import { getRun, listOpenPendingForRun } from './store/runs'

export type PlainAnswer = 'approve' | 'refuse'

const phrases = (list: string) => list.split('|').map((p) => p.split(' '))
const APPROVE = phrases(
  'yes|y|yep|yeah|yup|ya|sure|ok|okay|do it|do that|go ahead|go for it|go|approve|approve it|approved|accept|accept it|' +
  'confirm|confirmed|proceed|sounds good|looks good|lgtm|ship it|apply it|start it|run it|absolutely|of course|please do|definitely',
)
const REFUSE = phrases(
  "no|n|nope|nah|cancel|cancel it|dismiss|dismiss it|deny|decline|reject|don't|dont|do not|don't do it|dont do it|" +
  "do not do it|not now|never mind|nevermind|skip|skip it|no way",
)
/** Words that change nothing about the answer. */
const COURTESY = phrases('please|pls|plz|thanks|thank you|thx|ty|then')
/** A plain answer is a few words; a longer message says more than yes or no. */
const MAX_WORDS = 8

/** The longest phrase of `list` the words start with at `at`, as a word count; 0 when none. */
function match(words: string[], at: number, list: string[][]): number {
  let best = 0
  for (const phrase of list) {
    if (phrase.length > best && phrase.every((word, i) => words[at + i] === word)) best = phrase.length
  }
  return best
}

/**
 * What a message says when it is nothing but an approval ("yes", "do it", "go ahead, thanks") or a refusal ("no",
 * "cancel"); null for anything else, a mix of both included.
 */
export function plainAnswer(text: string): PlainAnswer | null {
  const words = text.normalize('NFKC').toLowerCase().replace(/[’‘]/gu, "'").replace(/[^\p{L}\p{N}'\s]+/gu, ' ').trim().split(/\s+/u)
  if (!words[0] || words.length > MAX_WORDS) return null
  const said = new Set<PlainAnswer>()
  for (let at = 0; at < words.length;) {
    const yes = match(words, at, APPROVE)
    const no = match(words, at, REFUSE)
    const courtesy = match(words, at, COURTESY)
    const step = Math.max(yes, no, courtesy)
    if (!step) return null
    if (step === yes) said.add('approve')
    else if (step === no) said.add('refuse')
    at += step
  }
  return said.size === 1 ? [...said][0]! : null
}

export interface TypedAnswerDeps {
  db: DatabaseSync
  /** Answers the run's managed agent request as the composer's Review does. */
  answerManaged(runId: string, requestId: string, accept: boolean): Promise<void>
  /** Answers a tool approval as its card does. */
  answerPending(pendingId: string, answer: RequestAnswer): Promise<AnswerResult>
}

/**
 * Answers everything run `runId` waits on the user for when `text` plainly approves or refuses and every one of them
 * takes that answer; true when it answered something, and the message is not sent. A question, an approval Orbit
 * cannot accept (or decline) from here, or a run that is stopping leaves all of them to the panel, and the message goes
 * on as typed; so does one whose requests all ended before it arrived.
 */
export async function answerTyped(deps: TypedAnswerDeps, runId: string, text: string): Promise<boolean> {
  const answer = plainAnswer(text)
  if (!answer) return false
  const accept = answer === 'approve'
  const { db } = deps
  if (getRun(db, runId)?.stopping) return false
  const managed = managedRequests(db).get(runId)
  const request = managed && managed.expiresAt > Date.now() ? managed.view.id : undefined
  const starts = startProposals(db, runId)
  const approvals = listOpenPendingForRun(db, runId)
  if (!request && !starts.length && !approvals.length) return false
  const answerable = approvals.every((p) => {
    const view = describePending(p)
    return view.kind === 'approval' && (accept ? !view.acceptBlocked : !view.declineDisabled)
  })
  if (!answerable) return false
  // The managed request first: its answer can still be refused (it changed, or Stop began), and then nothing else is.
  if (request) await deps.answerManaged(runId, request, accept)
  let answered = !!request
  for (const start of starts) answered = answerStartProposal(db, runId, start.id, accept) || answered
  for (const p of approvals) {
    const result = await deps.answerPending(p.id, { kind: 'approval', decision: accept ? 'accept' : 'decline' })
    answered = result.ok || answered
  }
  return answered
}
