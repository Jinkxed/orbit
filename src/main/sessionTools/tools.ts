/**
 * What the `orbit` MCP server's tools do (mcp.ts): a session Orbit runs starts side sessions under itself, as the
 * thread view's + does, and lists the ones it started. A side session starts on its parent's provider, model, effort,
 * speed and folder, picked again by the + button's rule (choiceForModel) when the agent names another provider or
 * model, and always on its parent's permission profile and within the folders it reaches, so a session never gets more
 * by starting another.
 */
import { realpath } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { SOURCE_LABEL } from '../../shared/commands'
import { choiceForModel, DEFAULT_MODEL, findModel } from '../../shared/models'
import { runDisplayTitle, runState } from '../../shared/runs'
import { isObserved } from '../../shared/outside'
import { isStale, runWaitingReason, runWorking } from '../../shared/status'
import { PARENT_NOT_STARTED } from '../../shared/thread'
import { isProvider, type NeedsYouReason, type PendingRequest, type Provider, PROVIDERS, type Run } from '../../shared/types'
import { sessionLink } from '../deepLink'
import { isInside } from '../paths'
import { isProtectedFolder } from '../protectedPaths'
import { serialByKey } from '../serial'
import { type SessionsDeps, startSession } from '../sessions'
import { stmt } from '../store/db'
import { finalAnswers, getRun, listChildRuns, openDelivery, openPendingKinds } from '../store/runs'
import { LIST_TOOL, type SessionToolHandlers } from './mcp'

/** The most side sessions one card may have running at once, at any depth: a session that starts more is refused. */
export const MAX_LIVE_SIDE_SESSIONS = 8

/** The most of a side session's latest reply the list shows; the rest is one open of its link away. */
export const REPLY_CHARS = 2000

/** What the agent passed to start_side_session, checked. */
interface StartArgs {
  prompt: string
  provider?: Provider
  model?: string
  folder?: string
}

function parseStartArgs(args: Record<string, unknown>): StartArgs {
  const { prompt, provider, model, folder } = args
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required: the side session\'s whole task')
  if (provider !== undefined && !isProvider(provider)) throw new Error(`provider must be one of claude, codex or gemini, not ${JSON.stringify(provider)}`)
  if (model !== undefined && (typeof model !== 'string' || !model)) throw new Error('model must be a model id')
  if (folder !== undefined && (typeof folder !== 'string' || !folder.startsWith('/'))) throw new Error('folder must be an absolute path')
  return { prompt, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(folder ? { folder } : {}) }
}

/**
 * The parent of the session `key` (`provider:nativeRef`) as a key: its newest run's, else that of the outside session
 * Orbit lists on it (a bare native ref of the same provider, as the board reads it); null when neither names one.
 */
function parentOf(db: DatabaseSync, key: string): string | null {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return null
  const { provider, nativeRef } = card
  const run = stmt(db, 'SELECT parent_ref FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(provider, nativeRef) as
    | { parent_ref: string | null }
    | undefined
  if (run?.parent_ref) return run.parent_ref
  const outside = stmt(db, 'SELECT parent_ref FROM external_sessions WHERE provider = ? AND native_ref = ?').get(provider, nativeRef) as { parent_ref: string | null } | undefined
  return outside?.parent_ref ? sessionRefKey(provider, outside.parent_ref) : null
}

/** The key of the top session of the card `run` is on: parent links walked up, through runs and outside sessions alike. */
export function topOf(db: DatabaseSync, run: Pick<Run, 'provider' | 'nativeRef'>): string {
  let top = sessionRefKey(run.provider, run.nativeRef ?? '')
  const seen = new Set([top])
  for (let parent = parentOf(db, top); parent && !seen.has(parent); parent = parentOf(db, top)) {
    seen.add(parent)
    top = parent
  }
  return top
}

/**
 * How many runs under the session `top`, at any depth, are running now: their turn running, or work they started
 * going on between turns (a loop, background jobs), which wakes them and spends as a turn does (runWorking).
 */
export function liveUnder(db: DatabaseSync, top: string): number {
  const now = Date.now()
  let live = 0
  const visited = new Set([top])
  const stack = [top]
  const visit = (key: string | null) => {
    if (key && !visited.has(key)) {
      visited.add(key)
      stack.push(key)
    }
  }
  while (stack.length) {
    const key = stack.pop()!
    for (const child of listChildRuns(db, key)) {
      // One gone quiet (its CLI wedged, last seen working) is not held against the card: a Stop or restart settles it.
      if (runWorking(child, now) && !(child.status === 'running' && isStale(child.lastEventAt, now))) live++
      visit(child.nativeRef && sessionRefKey(child.provider, child.nativeRef))
    }
    // Outside side sessions (Orbit did not start them, so they do not count) can have runs of Orbit's under them.
    for (const child of outsideChildren(db, key)) visit(child)
  }
  return live
}

/** The outside sessions Orbit lists that were started under the session `key`, as keys. */
function outsideChildren(db: DatabaseSync, key: string): string[] {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return []
  const rows = stmt(db, 'SELECT native_ref FROM external_sessions WHERE provider = ? AND parent_ref = ?').all(card.provider, card.nativeRef) as { native_ref: string }[]
  return rows.map((r) => sessionRefKey(card.provider, r.native_ref))
}

/** The run a tool call came from: one Orbit runs, started (it has a provider session to start side sessions under). */
function callingRun(db: DatabaseSync, runId: string): Run & { nativeRef: string } {
  const run = getRun(db, runId)
  if (!run) throw new Error('Orbit has no record of this session, so it cannot start side sessions for it')
  if (!run.nativeRef) throw new Error(PARENT_NOT_STARTED)
  return run as Run & { nativeRef: string }
}

/**
 * The folder an agent named for its side session, when its parent may give one there. The folder is part of what a
 * session may touch: under `auto` (Codex's workspace-write sandbox, agy's in-folder edits) a session reaches only its
 * own folder, so its side session may work only there or below (both resolved through symlinks), never somewhere its
 * parent could not write. A `full` session reaches everywhere already, so any folder goes.
 */
async function childFolder(parent: Pick<Run, 'folder' | 'permissionProfile'>, requested: string): Promise<string> {
  if (parent.permissionProfile === 'full') return requested
  const root = await realpath(parent.folder).catch(() => {
    throw new Error(`This session's own folder (${parent.folder || 'none'}) is gone, so a side session cannot be placed inside it`)
  })
  const target = await realpath(requested).catch(() => {
    throw new Error(`${requested} is not a folder that exists`)
  })
  if (!isInside(root, target)) {
    throw new Error(
      `A side session can work only in this session's folder (${parent.folder}) or a folder inside it, since this session cannot write elsewhere. Ask the user to start one in ${requested} from Orbit.`,
    )
  }
  // Edits in a protected location (.git, agent settings, CI and the like) ask the user from the parent's folder; from
  // inside one, its name would no longer be in the path those checks read, so a side session is never placed there.
  const rel = relative(root, target)
  if (rel && isProtectedFolder(rel.split(sep))) {
    throw new Error(
      `${requested} is, or leads into, a protected location (git, agent settings, CI, shell or launch config; edits there ask the user), so a side session cannot work from it. Ask the user to start one there from Orbit.`,
    )
  }
  // The folder as checked, so a link swapped in after the check cannot move the side session elsewhere.
  return target
}

/**
 * How far each provider's `auto` reaches without asking Chad: Antigravity asks before every command
 * (providers/gemini/autoAllow.ts), Codex runs them without asking inside its workspace-write sandbox (codexPermissions),
 * Claude runs them unsandboxed, gated by its auto mode only (claudePermissionMode). tools.test.ts pins those facts.
 */
const AUTO_REACH: Record<Provider, number> = { gemini: 0, codex: 1, claude: 2 }

/**
 * Refuses a side session on a provider whose `auto` reaches further than its parent's, so an `auto` session cannot get
 * out of its own confinement by starting another (a Codex session out of its sandbox through Claude). A `full`
 * session reaches everywhere already, so any provider goes.
 */
function assertConfined(parent: Pick<Run, 'provider' | 'permissionProfile'>, provider: Provider): void {
  if (parent.permissionProfile === 'full' || AUTO_REACH[provider] <= AUTO_REACH[parent.provider]) return
  const allowed = PROVIDERS.filter((p) => AUTO_REACH[p] <= AUTO_REACH[parent.provider])
  throw new Error(
    `This ${SOURCE_LABEL[parent.provider]} session can start side sessions only on ${allowed.map((p) => SOURCE_LABEL[p]).join(' or ')}: a ${SOURCE_LABEL[provider]} one would run with fewer limits than this session has. Ask the user to start it from Orbit.`,
  )
}

/**
 * The provider, model, effort and speed a side session starts on: the parent's own when the agent names none (a model
 * Orbit no longer lists gives way to its provider's default), else the named model (its provider, when none is named),
 * or the named provider's default, picked from the parent's as the + button does (choiceForModel: effort carries within
 * a provider when the model takes it, fast when the model offers it).
 */
function childChoice(parent: Run, args: Pick<StartArgs, 'provider' | 'model'>) {
  const provider = args.provider ?? (args.model ? findModel(args.model)?.provider : undefined) ?? parent.provider
  const own = findModel(parent.model)?.provider === parent.provider ? parent.model : DEFAULT_MODEL[parent.provider].model
  const model = args.model ?? (provider === parent.provider ? own : DEFAULT_MODEL[provider].model)
  const found = findModel(model)
  if (!found || found.provider !== provider) throw new Error(`${model} is not a ${provider} model Orbit knows`)
  return choiceForModel(found.id, parent.fast, parent)
}

/**
 * Starts a side session under run `runId` (start_side_session) and says what started, with its link. Refused when the
 * card already has MAX_LIVE_SIDE_SESSIONS running, or when the start itself fails. Starts on one card count and write
 * their row one at a time (`oneAtATime`, held until the row is written, not while the CLI starts), so calls made in
 * parallel cannot all pass the count.
 */
async function startSideSession(deps: SessionsDeps, oneAtATime: ReturnType<typeof serialByKey<string>>, runId: string, raw: Record<string, unknown>): Promise<string> {
  const args = parseStartArgs(raw)
  const parent = callingRun(deps.db, runId)
  // Never more than the parent: its permission profile, a provider confined as much, a folder it reaches.
  const choice = childChoice(parent, args)
  assertConfined(parent, choice.provider)
  const input = {
    ...choice,
    folder: args.folder ? await childFolder(parent, args.folder) : parent.folder,
    permissionProfile: parent.permissionProfile,
    text: args.prompt,
    images: [],
    parent: { ref: { type: 'run', id: runId }, fork: false },
  }
  let started: Promise<Run> | null = null
  const top = topOf(deps.db, parent)
  await oneAtATime(
    top,
    () =>
      new Promise<void>((written) => {
        const live = liveUnder(deps.db, top)
        if (live >= MAX_LIVE_SIDE_SESSIONS) {
          throw new Error(
            `This session's card already has ${live} side sessions running, the most Orbit runs at once. Wait for one to finish (${LIST_TOOL} shows them), then start the next.`,
          )
        }
        started = startSession(deps, input, undefined, () => written())
        started.then(() => written(), () => written())
      }),
  )
  const child = await started!
  if (child.status === 'failed') throw new Error(`The side session did not start: ${child.error ?? 'its CLI failed to start'}`)
  // What the start recorded about its first message: a Stop that kept it from being sent records it to send fresh
  // (supervisor startFailed); any other uncertain delivery may or may not have reached the child.
  const undelivered = openDelivery(deps.db, child.id)
  if (undelivered?.resend === 'fresh') throw new Error('The side session was stopped before its task was sent, so nothing reached it')
  if (undelivered) throw new Error(`The side session may not have received its task; check ${LIST_TOOL} before starting it again`)
  const where = child.nativeRef ? ` Link: ${sessionLink(child.provider, child.nativeRef)}` : ''
  // A goal's run has no card of its own on the board to fold a side session under.
  const shows = parent.goalId === null ? 'shows under this session in Orbit' : 'shows on Orbit\'s board as a card of its own'
  // Delivered, then stopped (or being stopped) at once: it got its task, but may not be working on it.
  const stopped = child.status === 'interrupted' || child.status === 'starting' || child.stopping ? ` A Stop was made on it as it started; check ${LIST_TOOL} for where it stands.` : ''
  return `Started side session "${runDisplayTitle(child)}" on ${child.provider} (${child.model}) in ${child.folder}. It runs on its own and ${shows}.${where}${stopped}`
}

const WAITING: Record<NeedsYouReason, string> = {
  approval: 'Waiting on the user to approve a tool call',
  question: 'Waiting on the user to answer its question',
  text: 'Waiting on the user (its reply asks something)',
}

/** How a side session stands, as list_side_sessions says it: as its thread view does, except a turn it ended is said so. */
function standing(run: Run, openKinds: readonly PendingRequest['kind'][], now: number): string {
  const reason = runWaitingReason(run, openKinds)
  if (reason) return WAITING[reason]
  // Idle with nothing else going on (no loop or background work, no Stop under way, not continued elsewhere): to its
  // parent, a turn it ended.
  if (run.status === 'idle' && !run.stopping && !runWorking(run, now) && !isObserved(run)) return 'Finished its turn'
  const { text } = runState(run, now)
  return run.status === 'failed' && run.error ? `${text}: ${run.error}` : text
}

/** The side sessions under run `runId` (it started them, or Chad did from its thread view), oldest first, as list_side_sessions says them. */
export function listSideSessions(db: DatabaseSync, runId: string): string {
  const now = Date.now()
  const parent = callingRun(db, runId)
  const runs = listChildRuns(db, sessionRefKey(parent.provider, parent.nativeRef))
  if (!runs.length) return 'This session has no side sessions.'
  const ids = runs.map((r) => r.id)
  const [open, replies] = [openPendingKinds(db, ids), finalAnswers(db, ids)]
  return runs
    .map((run, i) => {
      const lines = [`${i + 1}. ${runDisplayTitle(run)} (${run.provider}, ${run.model}): ${standing(run, open.get(run.id) ?? [], now)}`]
      if (run.nativeRef) lines.push(`   Link: ${sessionLink(run.provider, run.nativeRef)}`)
      const reply = replies.get(run.id)?.trim()
      if (reply) lines.push(`   Latest reply:\n${cutReply(reply).replace(/^/gm, '   > ')}`)
      return lines.join('\n')
    })
    .join('\n\n')
}

/** A reply as the list shows it: whole, or its first REPLY_CHARS characters (code points, so an emoji is never split). */
function cutReply(reply: string): string {
  const chars = Array.from(reply)
  return chars.length > REPLY_CHARS ? `${chars.slice(0, REPLY_CHARS).join('')}… (cut; open the link for the rest)` : reply
}

/** The tools for the MCP server, bound to Orbit's sessions. */
export function sessionToolHandlers(deps: SessionsDeps): SessionToolHandlers {
  const oneAtATime = serialByKey<string>()
  return {
    start: (runId, args) => startSideSession(deps, oneAtATime, runId, args),
    list: async (runId) => listSideSessions(deps.db, runId),
  }
}
