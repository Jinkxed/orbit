import { realpathSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { type ModelMention, modelMentions } from '../../shared/modelNames'
import { agentLabel, choiceForModel, type ModelInfo, modelKey, modelLabel } from '../../shared/models'
import { FENCED_BLOCK } from '../../shared/parseMarkdown'
import { expandHome, isOrbitDriven } from '../../shared/outside'
import type { AgentChoice, CliProvider, Provider, Run } from '../../shared/types'
import { mayTouchInBackground } from '../backgroundAccess'
import { proposeStart } from '../managedRequests'
import { directoryIdentity, isInside, orbitHome, realOrSelf } from '../paths'
import type { DeliveryGuard } from '../providers/types'
import { recentFolders } from '../sessions'
import { stmt } from '../store/db'
import { inShift } from '../store/shifts'
import { getRun } from '../store/runs'
import { assertNotWorker } from './delegation'

// Case and word separators let "Field Notes" name "field-notes". Folder contents and activity do not vote.
const projectKey = (name: string) => name.normalize('NFC').toLowerCase().replace(/[\s_-]+/g, '')

export function resolveChildProject(db: DatabaseSync, folder: string, home: string): string {
  const path = expandHome(folder, home)
  if (isAbsolute(path)) return path
  const key = projectKey(folder)
  if (folder.includes('/') || !key) throw new Error('Use an absolute path or a project folder name.')
  const matches = [...new Set(recentFolders(db, 'background', Infinity, (path) => projectKey(basename(path)) === key)
    .map((path) => mayTouchInBackground(path) ? realOrSelf(path) : path))]
  if (matches.length === 1) return matches[0]!
  throw new Error(matches.length
    ? `More than one project in session history is named "${folder}". Ask the user for its absolute path.`
    : `No project in session history is named "${folder}". Use the project’s absolute path.`)
}

/** Only a Mac composer message that began the current turn can authorize a start. A steer supersedes it without
 * granting a new start, since some providers may queue steers or continue on their own. */
export function currentComposerRequest(db: DatabaseSync, run: Run) {
  if (run.status !== 'running' || run.stopping || !isOrbitDriven(run)) return
  const events = stmt(db, `SELECT seq, type, json_extract(payload, '$.composerRequest') AS request,
      json_extract(payload, '$.steer') AS steer, json_extract(payload, '$.replayed') AS replayed FROM events
    WHERE run_id = ? AND (type IN ('turn.started', 'turn.completed', 'run.failed', 'delivery.uncertain')
      OR (type = 'message' AND json_extract(payload, '$.role') = 'user' AND json_extract(payload, '$.historical') IS NULL))
    ORDER BY seq DESC LIMIT 2`).all(run.id) as { seq: number; type: string; request: string | null; steer: number | null; replayed: number | null }[]
  const [start, message] = events
  if (start?.type === 'turn.started' && !start.replayed && message?.type === 'message' && !message.steer && message.request?.trim()) {
    return { seq: message.seq, turnSeq: start.seq, text: message.request }
  }
}

interface ProjectGrant {
  folder: string
  identity: string
}

function projectIdentity(folder: string): string | null {
  try {
    return realpathSync.native(folder) === folder ? directoryIdentity(folder) : null
  } catch {
    return null
  }
}

/** Verify the exact project again before creating the child or delivering any turn to it. */
function checkProject(grant: ProjectGrant) {
  if (projectIdentity(grant.folder) !== grant.identity) throw new Error('The approved project folder changed. Choose the folder again in Orbit.')
}

/**
 * The user's request this turn, while the live turn is one their message in Orbit's composer began
 * (currentComposerRequest): that message and, when it is a short reaffirmation ("try now", "yes, do it"), the user's
 * message right before it, if they sent that one from the composer too. Only these words approve a side session: its
 * project from `texts`, its model from `mentions` (each text's model names), both newest first. What the user said
 * earlier in the conversation approves nothing now. Text the user pasted counts as their own, as typed text does;
 * fenced code and quoted lines are left out: they mark someone else's words.
 */
export interface UserWords {
  seq: number
  turnSeq: number
  texts: string[]
  mentions: ModelMention[][]
}

/** A message that only says to go ahead: a few words, no model names, counted as sent (fenced or quoted text included). */
const REAFFIRMS_WORDS = 6
const reaffirms = (sent: string) => sent.trim().split(/\s+/).length <= REAFFIRMS_WORDS && !modelMentions(sent).length

const CARRIED = [FENCED_BLOCK, /^[ \t]*>.*$/gmu]
export const ownWords = (text: string) => CARRIED.reduce((left, pattern) => left.replace(pattern, ' '), text)

export function userWords(db: DatabaseSync, run: Run, includePrevious = true): UserWords | undefined {
  const current = currentComposerRequest(db, run)
  if (!current) return
  if (!includePrevious) {
    const text = ownWords(current.text)
    return { seq: current.seq, turnSeq: current.turnSeq, texts: [text], mentions: [modelMentions(text)] }
  }
  // The message that began the turn and the user's message before it. One the composer did not send (another
  // session's, a slash command) has no request: a reaffirmation reaches no further back than it.
  const [asked, before] = (stmt(db, `SELECT json_extract(payload, '$.composerRequest') AS request FROM events
    WHERE run_id = ? AND seq <= ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'
      AND json_extract(payload, '$.historical') IS NULL
    ORDER BY seq DESC LIMIT 2`).all(run.id, current.seq) as { request: string | null }[]).map(({ request }) => request)
  const requests = [asked!, ...(before && reaffirms(asked!) ? [before] : [])]
  const texts = requests.map(ownWords)
  return { seq: current.seq, turnSeq: current.turnSeq, texts, mentions: texts.map(modelMentions) }
}

/** Whether the user named exactly this provider's model, by any of its names (modelNames.ts). */
export function userNamedModel(words: UserWords, choice: Pick<AgentChoice, 'provider' | 'model'>): boolean {
  const key = modelKey(choice.model, choice.provider)
  return words.mentions.some((mentions) => mentions.some(({ provider, model }) => provider === choice.provider && model && modelKey(model.id, provider) === key))
}

/**
 * The model the user means for a start the agent gave only a provider: the one their newest message naming that
 * provider's models names. Throws the question to ask when that message names more than one, or one Orbit lacks.
 */
export function userChosenModel(words: UserWords, provider: Provider): ModelInfo | undefined {
  for (const mentions of words.mentions) {
    const own = mentions.filter((m) => m.provider === provider)
    if (!own.length) continue
    const unknown = own.find((m) => !m.model)
    if (unknown) throw new Error(unknown.question)
    const models = [...new Map(own.map(({ model }) => [modelKey(model!.id, provider), model!])).values()]
    if (models.length === 1) return models[0]
    throw new Error(`The user named ${models.map((m) => m.label).join(' and ')}: ask which one to use, then pass it as model.`)
  }
}

/** Paths as written: after a space or opening bracket, starting at ~ or /, or whole inside quotes. */
const PATHS = /(?:^|[\s(\[])((?:~|\/)[^\s"'`“”‘’)\]]*)|["'`“‘]((?:~|\/)[^"'`”’\n]+)["'`”’]/gu

function matchesProjectPath(path: string, folder: string, home: string) {
  try {
    return realpathSync.native(expandHome(path, home)) === folder
  } catch {
    return false
  }
}

/** A path in the request needs no project history. A bare name must have resolved from it. */
function userNamedProject(db: DatabaseSync, words: UserWords, folder: string, given: string | undefined, home: string): boolean {
  const paths = new Set(words.texts.flatMap((text) => [...text.matchAll(PATHS)].map((m) => (m[1] ?? m[2])!.replace(/[.,;:!?]+$/u, ''))))
  if ([...paths].some(path => matchesProjectPath(path, folder, home))) return true
  const byName = given && !/^[~/]/.test(given) ? given : undefined
  const names = byName ? [folder, byName] : [folder]
  const keys = new Set(names.map((name) => projectKey(basename(name))).filter((key) => key.length > 1))
  const longest = Math.max(0, ...[...keys].map((key) => key.length))
  const named = words.texts.some((text) => {
    const parts = text.split(/[^\p{L}\p{M}\p{N}_.-]+/u).map((part) => projectKey(part.replace(/^[.-]+|[.-]+$/gu, ''))).filter(Boolean)
    // A name of several words, joined as projectKey joins them, no longer than the longest name.
    return parts.some((_, i) => {
      let joined = ''
      for (let j = i; j < parts.length; j++) {
        joined += parts[j]
        if (joined.length > longest) return false
        if (keys.has(joined)) return true
      }
      return false
    })
  })
  return named && (!!byName || recentFolders(db, 'background', 1, (path) => realOrSelf(path) === folder).length > 0)
}

/** How long a start proposal waits on the user, at most: as long as a managed agent request. */
const PROPOSAL_LIFETIME_MS = 30 * 60_000
/** What a proposal leaves of its call's time limit for the launch after the user approves (process starts can queue). */
const LAUNCH_ALLOWANCE_MS = 60_000

// Match the whole start instruction. Other phrasing goes to the composer for review.
// Task details after the first sentence cannot authorize a provider or project.
function parentRequest(text: string, prompt: string) {
  if (/\b(?:not|never|don['’]t|unless|if|cancel|ignore|disregard|hold off|scratch that|never mind|nevermind|after|when|once|until|later|tomorrow|wait|tonight|scheduled?)\b/iu.test(text)) return
  const sentences = text.trim().split(/\n|[.!?](?:\s|$)/u).map(line => line.trim()).filter(Boolean)
  const first = sentences.shift()?.replace(/^(?:(?:can|could|would|will) you )?(?:please )?/iu, '')
  if (!first) return
  for (const line of sentences) {
    if (/^(?:return its (?:Orbit )?link|do nothing else)$/iu.test(line)) continue
    const task = /^give it the prompt "([^"]+)"$/iu.exec(line)
    if (!task || task[1] !== prompt.trim() || modelMentions(line).length) return
  }
  const start = /^(?:(?:start|create|launch|spin up) (?:an? )?(?:new )?|open (?:an? )?new |(?:hand|send|pass|transfer) (?:this|it) (?:off )?to (?:an? )?new )(?:parent|top[ -]level|independent|standalone|root) session\b/iu
  if (!start.test(first)) return
  const settings = /^(?: (?:on|using) ([\w.-]+(?: \d+(?:\.\d+)?)?))?(?: with ((?:very|extra)[ -]high|xhigh|low|medium|high|max|ultra)(?: reasoning| effort)?)?(?: in (.+))?$/iu
  const match = settings.exec(first.replace(start, ''))
  if (!match) return
  const effort = match[2]?.toLowerCase().replace(/^(?:very|extra)[ -]high$/u, 'xhigh')
  return { model: match[1], effort, project: match[3]?.replace(/^["“'`]|["”'`]$/gu, '') }
}

function matchesParentProject(project: string, folder: string, given: string | undefined, home: string) {
  if (/^[~/]/.test(project)) return matchesProjectPath(project, folder, home)
  // A bare folder name was resolved uniquely from history by resolveChildProject.
  return !!given && !/^[~/]/.test(given) && projectKey(project) === projectKey(given)
}

/** A parent handoff or a side session outside the caller's fence. Pin the project through dispatch.
 * Only side sessions receive a grant for later messages. */
export async function directedStart(
  db: DatabaseSync,
  parent: Run & { nativeRef: string },
  choice: AgentChoice,
  words: UserWords | undefined,
  start: { folder: string; given?: string; home: string; prompt: string; worker: boolean; lifetimeMs: number; topLevel: boolean; sameFolder?: boolean },
  signal?: AbortSignal,
) {
  const { folder, given, home, topLevel } = start
  const kind = topLevel ? 'parent' : 'side'
  if (start.worker) throw new Error(`Automatic workers work only in this session's folder (${parent.folder}) or inside it: do this part yourself.`)
  if (topLevel && (!words || inShift(db, parent.id))) {
    throw new Error('Ask the user to request a new parent session in this session’s Orbit composer outside a Shift.')
  }
  if (isInside(realOrSelf(orbitHome()), folder)) throw new Error(`${folder} is Orbit's own data, so a ${kind} session cannot work from it.`)
  const identity = projectIdentity(folder)
  if (!identity) throw new Error(`${folder} cannot be read as a project folder.`)
  const grant = { folder, identity }
  const requested = () => {
    if (!words) return false
    if (topLevel) {
      const text = words.texts[0]!
      const request = parentRequest(text, start.prompt)
      if (!request) return false
      const effort = request.effort ?? choiceForModel(choice.model, parent.fast, parent, choice.provider).effort
      if (choice.effort !== effort) return false
      if (request.model) {
        if (!userNamedModel({ ...words, mentions: [modelMentions(request.model)] }, choice)) return false
      } else if (choice.provider !== parent.provider || choice.model !== parent.model || words.mentions[0]!.length) return false
      if (request.project) return matchesParentProject(request.project, folder, given, home)
      return start.sameFolder && !/\b(?:in|inside|folder|directory|project|repo)\b/iu.test(text) && !text.match(PATHS)
    }
    return userNamedProject(db, words, folder, given, home)
  }
  const sameRequest = (live: Run) => {
    const current = currentComposerRequest(db, live)
    if (!words || current?.turnSeq !== words.turnSeq || current.seq !== words.seq) throw new Error(`The user request changed before the ${kind} session started.`)
  }
  if (words && requested()) return launchGrant(db, parent, grant, words.seq, sameRequest, topLevel, signal)
  if (topLevel) {
    const live = getRun(db, parent.id)
    if (!live) throw new Error('The session requesting a handoff is gone.')
    sameRequest(live)
  }
  const label = topLevel ? agentLabel(choice.model, choice.fast, choice.effort, choice.provider) : modelLabel(choice.model, choice.provider)
  // Only a session the user works in from Orbit's composer shows a proposal; a shift runs with no one to approve it.
  if (!topLevel && (parent.origin !== 'orbit' || inShift(db, parent.id))) {
    throw new Error(`${folder} is outside this session's folder, so a ${label} side session can start there only if the user names that project in their message: ask the user to name it, or give its path, in their reply.`)
  }
  // Show the complete task the user is approving.
  const outcome = await proposeStart(db, parent.id, {
    provider: choice.provider as CliProvider, model: label, folder, task: start.prompt.trim(),
    ...(topLevel && { topLevel }),
  }, Math.min(PROPOSAL_LIFETIME_MS, Math.max(0, start.lifetimeMs - LAUNCH_ALLOWANCE_MS)), signal)
  signal?.throwIfAborted()
  if (outcome !== 'accepted') {
    throw new Error(outcome === 'dismissed'
      ? `The user declined starting a ${label} ${kind} session in ${folder}. Do not ask again unless they bring it up.`
      : `The user did not approve starting a ${label} ${kind} session in ${folder} in time: ask them whether to start it there.`)
  }
  if (topLevel && words) return launchGrant(db, parent, grant, words.seq, sameRequest, true, signal)
  // Each approval is its own request: a value no composer message's sequence number can take.
  return launchGrant(db, parent, grant, -Date.now() * 1000 - (proposalCount++ % 1000), (live) => {
    if (live.stopping) throw new Error('This session stopped before the side session started.')
  }, false, signal)
}

let proposalCount = 0

/**
 * The grant for a directed start: the parent as it was (its session, folder and permissions), still the same request
 * (`current`, given the parent as it is now), and the project folder the same one.
 */
function launchGrant(
  db: DatabaseSync, parent: Run & { nativeRef: string }, grant: ProjectGrant, requestSeq: number, current: (live: Run) => void, topLevel: boolean, signal?: AbortSignal,
) {
  let creation: 'pending' | 'creating' | 'cancelled' = 'pending'
  const check = () => {
    signal?.throwIfAborted()
    if (creation === 'cancelled') throw new Error('The earlier side session launch ended before creation.')
    const live = getRun(db, parent.id)
    if (!live || live.nativeRef !== parent.nativeRef || live.folder !== parent.folder ||
        live.permissionProfile !== parent.permissionProfile || inShift(db, parent.id)) {
      throw new Error(`The user request changed before the ${topLevel ? 'parent' : 'side'} session started.`)
    }
    current(live)
    if (!topLevel) assertNotWorker(db, parent.id)
    checkProject(grant)
  }
  check()
  let reserved: string | undefined
  const guard: DeliveryGuard = Object.assign(check, {
    requiresFreshInputs: true,
    onNativeCreate: () => { creation = 'creating' },
  })
  return {
    guard,
    claim(child: Run) {
      if (topLevel) {
        const inserted = stmt(db, `INSERT INTO parent_session_starts (run_id, source_key, request_run_id, request_seq)
          VALUES (?, ?, ?, ?) ON CONFLICT (request_run_id, request_seq) DO NOTHING`)
          .run(child.id, sessionRefKey(parent.provider, parent.nativeRef), parent.id, requestSeq)
        if (!inserted.changes) throw new Error('This request already started a parent session. Check the Orbit board.')
        reserved = child.id
        return
      }
      // Consume this launch for the requested provider and project even if the provider's delivery is uncertain.
      const inserted = stmt(db, `INSERT INTO directed_child_projects
        (run_id, parent_key, request_run_id, request_seq, provider, folder, identity) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (request_run_id, request_seq, provider, folder) DO NOTHING`)
        .run(child.id, sessionRefKey(parent.provider, parent.nativeRef), parent.id, requestSeq, child.provider, grant.folder, grant.identity)
      if (inserted.changes === 0) throw new Error('This request already started a child for this provider and project. Check its session in Orbit.')
      reserved = child.id
    },
    releaseBeforeCreate() {
      // Once the provider may have received creation, even a timeout with no native ref can be a live child.
      if (reserved && creation === 'pending' && !getRun(db, reserved)?.nativeRef) {
        // Aborted provider preparation can still reach its creation hook after the tool call has ended.
        creation = 'cancelled'
        stmt(db, topLevel ? 'DELETE FROM parent_session_starts WHERE run_id = ?' : 'DELETE FROM directed_child_projects WHERE run_id = ?').run(reserved)
      }
    },
  }
}

/** Only the parent can send into the approved child and only within its original project scope. */
export function directedChildGuard(db: DatabaseSync, parent: Run & { nativeRef: string }, child: Run & { nativeRef: string }) {
  const grant = stmt(db, 'SELECT folder, identity FROM directed_child_projects WHERE run_id = ? AND parent_key = ?')
    .get(child.id, sessionRefKey(parent.provider, parent.nativeRef)) as ProjectGrant | undefined
  if (!grant) return
  return () => {
    const live = getRun(db, child.id)
    if (!live || live.nativeRef !== child.nativeRef || live.folder !== grant.folder || live.extraFolders.length ||
        live.extraFoldersError || (live.permissionProfile === 'full' && parent.permissionProfile !== 'full')) {
      throw new Error('The side session’s access changed. Reply to it in Orbit.')
    }
    checkProject(grant)
  }
}
