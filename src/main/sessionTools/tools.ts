/**
 * What the `orbit` MCP server's tools do (mcp.ts): a session Orbit runs starts side sessions under itself, as the
 * thread view's + does, lists the ones it started, and says what it and they cost. A side session starts on its
 * parent's provider, model, effort, speed and folder, picked again by the + button's rule (choiceForModel) when the
 * agent names another provider or model (any provider), and always on its parent's permission profile and within the
 * folders it reaches.
 */
import { realpath } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, parseAgentDefault } from '../../shared/agents'
import { choiceForModel, findModel, startingChoice } from '../../shared/models'
import { runDisplayTitle, runState, runTurnLive } from '../../shared/runs'
import { isObserved } from '../../shared/outside'
import { DOT_PARENT_REF } from '../../shared/dot'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { isActive, runWaitingReason, runWorking } from '../../shared/status'
import { PARENT_NOT_STARTED } from '../../shared/thread'
import { type CliProvider, isCliProvider, type NeedsYouReason, type PendingRequest, type Provider, type Run } from '../../shared/types'
import { runLink, sessionLink } from '../../shared/orbitLinks'
import { plural } from '../../shared/text'
import { isInside } from '../paths'
import { tooBroad } from '../approvals/protocol'
import { isProtectedFolder } from '../protectedPaths'
import { FENCED_PROVIDERS, FOLDER_FENCE } from './fence'
import { serialByKey } from '../serial'
import { HeldElsewhereError, heldElsewhere, sendInOrbit, type SessionsDeps, startSession } from '../sessions'
import { stmt } from '../store/db'
import { getSetting } from '../store/settings'
import { finalAnswers, getRun, lastEventSeq, listChildRuns, newestRunOf, openDelivery, openPendingKinds } from '../store/runs'
import { costOfSession, rowCost, runCost } from '../store/costs'
import type { SessionRef } from '../store/scans'
import { costLines, formatUsd, type SessionCost } from '../../shared/cost'
import { LIST_TOOL, READ_TOOL, SEND_TOOL, START_TOOL, WAIT_TOOL, NOTICE_BODY_CHARS, NOTICE_TITLE_CHARS, type SessionToolHandlers } from './mcp'
import { parseSessionLink, readSessionText, THEIR_WORDS } from './read'
import type { TurnWaits, WaitEnd } from './waits'
import { oneDiscoveryPerAction } from '../skills/discover'
import { waitBudgetMs } from './launch'
import type { ShowNotice } from '../notices'
import { trimmedText } from '../../shared/guards'

/** The most side sessions one card may have running at once, at any depth: a session that starts more is refused. */
export const MAX_LIVE_SIDE_SESSIONS = 8

/** The most of a side session's latest reply the list shows; the rest is one open of its link away. */
export const REPLY_CHARS = 2000

/** What the agent passed to start_side_session, checked. */
interface StartArgs {
  prompt: string
  provider?: CliProvider
  model?: string
  folder?: string
  wait: boolean
}

function parseStartArgs(args: Record<string, unknown>): StartArgs {
  const { prompt, provider, model, folder } = args
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required: the side session\'s whole task')
  if (provider !== undefined && !isCliProvider(provider)) throw new Error(`provider must be one of claude, codex or gemini, not ${JSON.stringify(provider)}`)
  if (model !== undefined && (typeof model !== 'string' || !model)) throw new Error('model must be a model id')
  if (folder !== undefined && (typeof folder !== 'string' || !folder.startsWith('/'))) throw new Error('folder must be an absolute path')
  return { prompt, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(folder ? { folder } : {}), wait: parseWait(args) }
}

/** The `wait` flag start and send take: false when absent. */
function parseWait(args: Record<string, unknown>): boolean {
  const { wait = false } = args
  if (typeof wait !== 'boolean') throw new Error('wait must be true or false')
  return wait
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
  if (run?.parent_ref) return sessionParent(run.parent_ref)
  const outside = stmt(db, 'SELECT parent_ref FROM external_sessions WHERE provider = ? AND native_ref = ?').get(provider, nativeRef) as { parent_ref: string | null } | undefined
  const parent = sessionParent(outside?.parent_ref ?? null)
  return parent && sessionRefKey(provider, parent)
}

/**
 * A recorded parent ref as a session's parent: null for none, and for a dot's local task (DOT_PARENT_REF), which is its
 * own top, since the dot is not a session it is a side session of.
 */
const sessionParent = (ref: string | null): string | null => (ref && ref !== DOT_PARENT_REF ? ref : null)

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
 * The runs under the session `top`, at any depth, that hold a place under the cap (holdsPlace): their turn working, or
 * work they started going on between turns (a loop, background jobs), which wakes them and spends as a turn does.
 */
export function liveUnder(db: DatabaseSync, top: string): Run[] {
  const now = Date.now()
  // Outside side sessions (Orbit did not start them, so they do not count) can have runs of Orbit's under them.
  return sessionsUnder(db, top).runs.filter((child) => holdsPlace(child, now))
}

/**
 * Everything under the session `top`, at any depth, parent links walked down through runs and outside sessions alike:
 * every run started under one (`runs`, a session resumed in several runs once each), and the outside side sessions
 * Orbit lists (`outside`). Each session is walked once (by its key), so a parent cycle ends.
 */
function sessionsUnder(db: DatabaseSync, top: string): { runs: Run[]; outside: SessionRef[] } {
  const runs: Run[] = []
  const outside: SessionRef[] = []
  const visited = new Set([top])
  const stack = [top]
  const visit = (key: string | null) => {
    if (!key || visited.has(key)) return false
    visited.add(key)
    stack.push(key)
    return true
  }
  while (stack.length) {
    const key = stack.pop()!
    for (const child of listChildRuns(db, key)) {
      runs.push(child)
      visit(child.nativeRef && sessionRefKey(child.provider, child.nativeRef))
    }
    for (const child of outsideChildren(db, key)) if (visit(sessionRefKey(child.provider, child.nativeRef))) outside.push(child)
  }
  return { runs, outside }
}

/**
 * Whether a side session takes one of its card's places under MAX_LIVE_SIDE_SESSIONS: while its turn is live, as the
 * board judges it (runTurnLive: one Orbit drives while its process runs, however quiet; one Orbit only observes until
 * the board shows it stopped), whether it works or waits on the user; between turns, while work it started goes on
 * (runWorking). No clock frees it: one that is wedged holds its place until it is stopped, and the refusal names it.
 */
const holdsPlace = (child: Run, now: number): boolean => (isActive(child.status) ? runTurnLive(child, now) : runWorking(child, now))

/** The outside sessions Orbit lists that were started under the session `key`. */
function outsideChildren(db: DatabaseSync, key: string): SessionRef[] {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return []
  const rows = stmt(db, 'SELECT native_ref FROM external_sessions WHERE provider = ? AND parent_ref = ?').all(card.provider, card.nativeRef) as { native_ref: string }[]
  return rows.map((r) => ({ provider: card.provider, nativeRef: r.native_ref }))
}

/** Why a tool refuses a call from a run Orbit has no record of (`unknown`), or one with no provider session yet (`starting`). */
interface Refusals {
  unknown: string
  starting: string
}

const SIDE_SESSION_REFUSALS: Refusals = { unknown: 'Orbit has no record of this session, so it cannot start side sessions for it', starting: PARENT_NOT_STARTED }
const COST_REFUSALS: Refusals = {
  unknown: 'Orbit has no record of this session, so it cannot say what it cost',
  starting: 'This session is still starting, so it has no cost to read yet',
}

/** The run a tool call came from: one Orbit runs, started (it has a provider session); else the tool's `refusals`. */
function callingRun(db: DatabaseSync, runId: string, refusals = SIDE_SESSION_REFUSALS): Run & { nativeRef: string } {
  const run = getRun(db, runId)
  if (!run) throw new Error(refusals.unknown)
  if (!run.nativeRef) throw new Error(refusals.starting)
  return run as Run & { nativeRef: string }
}

/**
 * What the user does to start the side session themselves, from the parent's thread in Orbit: its + opens a child
 * session whose composer picks the folder. Said in full, since the agent relays it as the user's next step.
 */
function startItYourself(parent: { provider: Provider; nativeRef: string }, requested: string): string {
  return `To start it there, open this session in Orbit (${sessionLink(parent.provider, parent.nativeRef)}), click + (New child session) at the top of its thread, choose ${requested} as the child's folder, and send it the task.`
}

/**
 * The folder a side session works in: the one the agent named, else its parent's, when it may work there. The folder
 * is part of what a session may touch, so a side session never gets unchecked writes its parent did not have. A Codex
 * or Antigravity `auto` session writes anywhere in its folder unchecked (FOLDER_FENCE); Claude's `auto` checks each
 * action instead, wherever it runs.
 * - A `full` parent reaches everywhere already, so any folder goes.
 * - In the parent's own folder or below (both resolved through symlinks), any side session goes, except a fenced one
 *   from an unfenced parent in the home folder or above (tooBroad): it would write anywhere there unchecked.
 * - Outside it, only a Claude side session of a Claude parent (another repo, another worktree), never the home folder
 *   or above, and never a folder that is itself a protected location (~/.ssh, a repo's .git).
 * - Never a protected location (.git, agent settings, CI and the like) below the parent's folder either: edits there ask
 *   the user, and from inside one its name would no longer be in the path those checks read.
 * Each refusal says how the user starts it there themselves, from the parent's + in Orbit.
 */
async function childFolder(
  parent: Pick<Run, 'provider' | 'folder' | 'permissionProfile'> & { nativeRef: string },
  childProvider: Provider,
  requested: string | undefined,
  home: string,
): Promise<string> {
  if (parent.permissionProfile === 'full') return requested ?? parent.folder
  const fenced = FOLDER_FENCE[parent.provider] ?? FOLDER_FENCE[childProvider]
  const root = await realpath(parent.folder).catch(() => {
    // A Claude side session of a Claude parent may still go elsewhere; anything else needs the parent's folder.
    if (fenced || requested === undefined) throw new Error(`This session's own folder (${parent.folder || 'none'}) is gone, so a side session cannot be placed inside it`)
    return null
  })
  const target = requested === undefined ? root! : await realpath(requested).catch(() => {
    throw new Error(`${requested} is not a folder that exists`)
  })
  const named = requested ?? parent.folder
  const refuse = (why: string) => new Error(`${why} ${startItYourself(parent, named)}`)
  const broad = tooBroad(target, await realpath(home).catch(() => home))
  if (root !== null && isInside(root, target)) {
    if (broad && FOLDER_FENCE[childProvider] && !FOLDER_FENCE[parent.provider]) {
      throw refuse(`${named} is the home folder or above it, and ${FOLDER_FENCE[childProvider]}.`)
    }
    const rel = relative(root, target)
    if (rel && isProtectedFolder(rel.split(sep))) throw refuse(protectedWhy(named))
    return target
  }
  if (fenced) {
    throw refuse(`A side session started by, or running on, ${FENCED_PROVIDERS} can work only in this session's folder (${parent.folder}) or a folder inside it: ${fenced}.`)
  }
  if (broad) throw refuse(`${named} is the home folder or above it, too wide a reach for a side session an agent starts.`)
  if (isProtectedFolder(belowWorktree(target.split(sep).filter(Boolean)))) throw refuse(protectedWhy(named))
  // The folder as checked, so a link swapped in after the check cannot move the side session elsewhere.
  return target
}

/**
 * A path outside the parent's folder, as its protected locations are read: the whole path, except that a worktree an
 * agent keeps under a protected folder (repo/.claude/worktrees/<name>, ~/.codex/worktrees/<id>) counts from inside the
 * checkout, so another worktree is a folder like any other while ~/.ssh, ~/.claude/skills and repo/.git are not.
 */
function belowWorktree(segments: string[]): string[] {
  const lower = segments.map((s) => s.toLowerCase())
  // Only the agents' own layouts, with a worktree named, and nothing protected above them: never .git/worktrees (git's
  // own records), never a bare .claude/worktrees.
  const at = lower.findLastIndex((s, i) => s === 'worktrees' && AGENT_WORKTREE_HOMES.has(lower[i - 1] ?? '') && i + 1 < lower.length)
  return at < 0 || isProtectedFolder(segments.slice(0, at - 1)) ? segments : segments.slice(at + 2)
}

/** The folders agents keep their worktrees under: Claude Code's repo/.claude/worktrees, Codex's ~/.codex/worktrees. */
const AGENT_WORKTREE_HOMES = new Set(['.claude', '.codex'])

const protectedWhy = (folder: string) =>
  `${folder} is, or leads into, a protected location (git, agent settings, CI, shell or launch config; edits there ask the user), so a side session cannot work from it.`

/**
 * The provider, model, effort and speed a side session starts on: the parent's own when the agent names none (a model
 * Orbit no longer lists gives way to its provider's starting model), else the named model (its provider, when none is
 * named), or the named provider's starting model (startingChoice: the Settings default when it is that provider's),
 * picked from the parent's as the + button does (choiceForModel: effort carries when the model takes it, to another
 * provider's too, fast when the model offers it).
 */
function childChoice(db: DatabaseSync, parent: Run, args: Pick<StartArgs, 'provider' | 'model'>) {
  const provider = args.provider ?? (args.model ? (findModel(args.model, parent.provider) ?? findModel(args.model))?.provider : undefined) ?? parent.provider
  if (PROVIDER_TRAITS[provider].oneConversation) throw new Error('A side session runs on claude, codex or gemini, never the dot')
  const saved = parseAgentDefault(getSetting(db, AGENT_DEFAULT_KEY))
  const preferred = getSetting(db, AGENT_PREFERRED_KEY)
  const savedModel = saved && (preferred === 'gemini' ? findModel(saved.model, 'gemini') ?? findModel(saved.model) : findModel(saved.model))
  const starting = (p: Provider) => startingChoice(p, savedModel?.provider === p ? saved : null).model
  const own = findModel(parent.model, parent.provider)?.id ?? starting(parent.provider)
  const model = args.model ?? (provider === parent.provider ? own : starting(provider))
  const found = findModel(model, provider)
  if (!found) throw new Error(`${model} is not a ${provider} model Orbit knows`)
  return choiceForModel(found.id, parent.fast, parent, provider)
}

/**
 * Starts a side session under run `runId` (start_side_session) and says what started, with its link. Refused when the
 * card already has MAX_LIVE_SIDE_SESSIONS running, or when the start itself fails. Starts on one card count and write
 * their row one at a time (`oneAtATime`, held until the row is written, not while the CLI starts), so calls made in
 * parallel cannot all pass the count.
 */
async function startSideSession(
  deps: SessionsDeps,
  waits: TurnWaits,
  oneAtATime: ReturnType<typeof serialByKey<string>>,
  runId: string,
  raw: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const arrived = Date.now()
  const args = parseStartArgs(raw)
  const parent = callingRun(deps.db, runId)
  // Any provider (Chad, 2026-12-04: a Codex session may start a Claude one, without asking), on the parent's permission
  // profile and in a folder it reaches.
  const choice = childChoice(deps.db, parent, args)
  const input = {
    ...choice,
    folder: await childFolder(parent, choice.provider, args.folder, deps.home),
    permissionProfile: parent.permissionProfile,
    text: args.prompt,
    images: [],
    parent: { ref: { type: 'run', id: runId }, fork: false },
  }
  let started: Promise<Run> | null = null
  const top = topOf(deps.db, parent)
  // The start is one action for skill discovery, as Chad's is; a wait after it is not (its reads would all be the start's).
  const child = await oneDiscoveryPerAction(async () => {
    await oneAtATime(
      top,
      () =>
        new Promise<void>((written) => {
          assertRoomUnder(deps.db, top)
          started = startSession(deps, input, undefined, () => written())
          started.then(() => written(), () => written())
        }),
    )
    return started!
  })
  if (child.status === 'failed') throw new Error(`The side session did not start: ${child.error ?? 'its CLI failed to start'}`)
  // What the start recorded about its first message: a Stop that kept it from being sent records it to send fresh
  // (supervisor startFailed); any other uncertain delivery may or may not have reached the child.
  const undelivered = openDelivery(deps.db, child.id)
  if (undelivered?.event.resend === 'fresh') throw new Error('The side session was stopped before its task was sent, so nothing reached it')
  if (undelivered) throw new Error(`The side session may not have received its task; check ${LIST_TOOL} before starting it again`)
  const link = runLink(child)
  const where = link ? ` Link: ${link}` : ''
  // Delivered, then stopped (or being stopped) at once: it got its task, but may not be working on it.
  const stopped = child.status === 'interrupted' || child.status === 'starting' || child.stopping ? ` A Stop was made on it as it started; check ${LIST_TOOL} for where it stands.` : ''
  const said = `Started side session "${runDisplayTitle(child)}" on ${child.provider} (${child.model}) in ${child.folder}. It runs on its own and shows under this session in Orbit.${where}${stopped}`
  if (!args.wait) return said
  return `${said}\n\n${await waitedText(waits, parent, child, 0, arrived, signal)}`
}

/**
 * Refuses a start or send that would put more than MAX_LIVE_SIDE_SESSIONS to work under card `top`, naming every one
 * running there. A send's `sendingTo` takes no new place when it holds one already, or when it is the card's top
 * session, which is never one of its side sessions.
 */
function assertRoomUnder(db: DatabaseSync, top: string, sendingTo?: Pick<Run, 'id' | 'provider' | 'nativeRef'>): void {
  if (sendingTo && sessionRefKey(sendingTo.provider, sendingTo.nativeRef ?? '') === top) return
  const live = liveUnder(db, top)
  if (live.length < MAX_LIVE_SIDE_SESSIONS || live.some((r) => r.id === sendingTo?.id)) return
  // Every one under the card, at any depth (LIST_TOOL shows only the caller's own), each as Orbit shows it.
  const now = Date.now()
  const names = live.map((r) => {
    const link = runLink(r)
    return `- ${JSON.stringify(runDisplayTitle(r))} on ${r.provider}, ${runState(r, now).text.toLowerCase()}${link ? `: ${link}` : ''}`
  })
  throw new Error(
    `This session's card already has ${live.length} side sessions running, the most Orbit runs at once. Wait for one of these to finish first; if one looks stuck, or waits for the user, ask the user to stop or answer it in Orbit:\n${names.join('\n')}`,
  )
}

/**
 * Waits from run `parent` on its side session `child`'s turn after event `afterSeq`, and says how it ended. The call
 * arrived at `arrived`: its CLI's limit runs from then, so what the start or send took (a CLI start, a resume) comes
 * out of the wait's budget.
 */
async function waitedText(waits: TurnWaits, parent: Run, child: Run, afterSeq: number, arrived: number, signal: AbortSignal | undefined): Promise<string> {
  const end = await waits.wait(parent.id, child.id, afterSeq, Math.max(0, arrived + budgetOf(parent) - Date.now()), signal)
  return outcomeText(end.kind === 'still-working' ? { ...end, waitedMs: Date.now() - arrived } : end, child)
}

/**
 * The session that started run `caller`'s session as a side session, when Orbit runs it: its newest run. Null for a top
 * session, and for one started by a session Orbit only lists (it cannot send there).
 */
function starterOf(db: DatabaseSync, caller: Run & { nativeRef: string }): (Run & { nativeRef: string }) | null {
  const card = parseCardKey(parentOf(db, sessionRefKey(caller.provider, caller.nativeRef)) ?? '')
  // Found by its native ref, so it has one.
  return card?.kind === 'session' ? (newestRunOf(db, card.provider, card.nativeRef) as (Run & { nativeRef: string }) | null) : null
}

/**
 * The session an orbit:// link names, when run `caller` may send to it and wait on it: one of its own side sessions
 * (started under its session, by it or by the user from its +), or the session that started it (`starter`), so either
 * end of a handoff can take the next turn. Its newest run. Rejects with why for any other link, so an agent never
 * drives a session outside its own handoffs.
 */
function reachable(db: DatabaseSync, caller: Run & { nativeRef: string }, link: unknown): { target: Run; starter: boolean } {
  if (typeof link !== 'string' || !link.trim()) throw new Error(`session is required: the session's orbit:// link, from ${START_TOOL} or ${LIST_TOOL}`)
  const parsed = parseSessionLink(link.trim())
  const named = (r: Run | null): r is Run => r !== null && r.provider === parsed.provider && r.nativeRef === parsed.ref
  const child = listChildRuns(db, sessionRefKey(caller.provider, caller.nativeRef)).findLast(named)
  if (child) return { target: child, starter: false }
  const starter = starterOf(db, caller)
  if (named(starter)) return { target: starter, starter: true }
  throw new Error(
    `${link} is neither one of this session's side sessions nor the session that started it. ${SEND_TOOL} and ${WAIT_TOOL} take only the sessions ${LIST_TOOL} shows; use ${READ_TOOL} to read any other session.`,
  )
}

/**
 * Refuses a send or wait from run `caller` on `target` while `target` waits on `caller`: each would wait on the other
 * until their calls gave out. The caller's final answer is what it waits for.
 */
function assertNotWaitedOnBy(waits: TurnWaits, caller: Run, target: Run, name: string): void {
  if (waits.waitsOn(target.id, caller.id)) {
    throw new Error(`${name} is waiting for this session's reply, so it cannot take a message or be waited on now. End your turn: your final answer is the reply it gets.`)
  }
}

/**
 * Sends a follow-up to one of run `runId`'s own side sessions, or to the session that started it (send_to_session), as
 * the user's reply from its thread view would, so a draft, review and revise loop stays one conversation per agent and
 * either end can take the next turn. A message to the starter says which side session sent it. The guards a start has
 * hold here too: the card's cap of live side sessions (the card's own top session takes no place), a session reaching
 * no further than its caller (its permission profile and folder, as childFolder rules a new one's), never into a turn
 * that is still running (wait for it first), and never to a session waiting on the caller. With `wait`, resolves once
 * its turn ends (TurnWaits) to its reply.
 */
async function sendToSession(
  deps: SessionsDeps,
  waits: TurnWaits,
  oneAtATime: ReturnType<typeof serialByKey<string>>,
  runId: string,
  raw: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const arrived = Date.now()
  const { prompt } = raw
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required: the message to send it')
  const wait = parseWait(raw)
  const caller = callingRun(deps.db, runId)
  const { target, starter } = reachable(deps.db, caller, raw['session'])
  const name = `"${runDisplayTitle(target)}"`
  // What the caller does instead of a send refused for its target's reach: to its starter, its final answer (which a
  // wait on it returns) carries what it would have said.
  const instead = starter ? STARTER_INSTEAD : 'Ask the user to reply to it in Orbit.'
  if (target.permissionProfile === 'full' && caller.permissionProfile !== 'full') {
    throw new Error(`${name} runs with full permissions and this session does not, so it cannot send to it. ${instead}`)
  }
  if (starter) {
    // The same reach rule holds upward; a refusal here says why, not how to start a side session.
    await childFolder(caller, target.provider, target.folder, deps.home).catch(() => {
      throw new Error(`${name} works in ${target.folder}, further than this session may reach from ${caller.folder}, so it cannot send to it. ${instead}`)
    })
  } else {
    await childFolder(caller, target.provider, target.folder, deps.home)
  }
  const top = topOf(deps.db, caller)
  const link = runLink(target)
  // To its starter, a side session's message is one more agent's words, not the user's: it says whose they are.
  const text = starter ? `From your side session "${runDisplayTitle(caller)}" (${sessionLink(caller.provider, caller.nativeRef)}), not from the user:\n\n${prompt}` : prompt
  let afterSeq = 0
  // The send is one action for skill discovery, as Chad's reply is; a wait after it is not.
  await oneDiscoveryPerAction(() =>
    oneAtATime(top, async () => {
      // Its turn running (not only work it left going between turns, which a reply may join, as the user's may), a
      // message still on its way to it, or one waiting on the user, takes no follow-up yet.
      const current = getRun(deps.db, target.id) ?? target
      assertNotWaitedOnBy(waits, caller, current, name)
      const held = waits.held(current)
      if (held === 'working') throw new Error(`${name} is still working on its turn. Call ${WAIT_TOOL} with its link to wait for its reply, then send the follow-up.`)
      if (held) throw new Error(`${name} is ${WAITING[held].toLowerCase()}. Ask the user to answer it in Orbit, then send.`)
      // One that holds a place already (work going on between turns) takes no new one, nor does the card's top session.
      assertRoomUnder(deps.db, top, current)
      afterSeq = lastEventSeq(deps.db, current.id)
      // Held under the card's lock until it is sent: the run reads running by then, so a start or send meanwhile counts it.
      // Only as a turn Orbit runs: the folder and permission checks above, and the wait below, hold for no other.
      try {
        await sendInOrbit(deps, current, { text, images: [] })
      } catch (err) {
        if (err instanceof HeldElsewhereError) {
          throw new Error(`${name} cannot take a message from here. ${ELSEWHERE} A message sent from here would go there, and Orbit could not wait for its reply. ${starter ? STARTER_INSTEAD : 'Start a new side session instead.'}`)
        }
        throw err
      }
    }),
  )
  const sent = `Sent to ${name}${link ? ` (${link})` : ''}.`
  if (!wait) return `${sent} It works on it on its own; call ${WAIT_TOOL} for its reply.`
  return `${sent}\n\n${await waitedText(waits, caller, getRun(deps.db, target.id) ?? target, afterSeq, arrived, signal)}`
}

/** What a side session does when it cannot send to its starter: end its turn, whose final answer reaches it. */
const STARTER_INSTEAD = 'End your turn with what it should know instead: your final answer is what it reads.'

/** Why Orbit can neither send into a session nor wait on it: its turns run where Orbit does not run them. */
const ELSEWHERE = 'It is open where Orbit does not run its turns (a terminal, or another app).'

/**
 * Waits for one of run `runId`'s own side sessions, or the session that started it, to end its turn (wait_for_session)
 * and says how it ended, with its reply. One that is not working says so at once, with its latest reply.
 */
async function waitForSession(deps: SessionsDeps, waits: TurnWaits, runId: string, raw: Record<string, unknown>, signal: AbortSignal | undefined): Promise<string> {
  const arrived = Date.now()
  const caller = callingRun(deps.db, runId)
  const { target } = reachable(deps.db, caller, raw['session'])
  const name = `"${runDisplayTitle(target)}"`
  assertNotWaitedOnBy(waits, caller, target, name)
  // Its turns there never reach Orbit's record of it, so no wait here would see one end.
  if (heldElsewhere(deps, target)) throw new Error(`${name} cannot be waited on from here. ${ELSEWHERE} Read what it has said with ${READ_TOOL}.`)
  return waitedText(waits, caller, target, waits.afterSeqFor(target), arrived, signal)
}

/** How long a wait from run `caller` lasts at most: the longest call its CLI allows (waitBudgetMs). */
const budgetOf = (caller: Run): number => waitBudgetMs(isCliProvider(caller.provider) ? caller.provider : 'gemini')

/** How a waited-on side session's turn ended, as the agent reads it: what happened, then its reply whole. */
export function outcomeText(end: WaitEnd, child: Run): string {
  const name = `"${runDisplayTitle(child)}"`
  const link = runLink(child)
  switch (end.kind) {
    case 'gone':
      return `Orbit no longer has a record of ${name}.`
    case 'lost':
      return `${name} stopped mid-turn: the process it ran in outside Orbit ended before it finished. Read what it said with ${READ_TOOL}.`
    case 'not-sent':
      return `${name} did not get its last message: it was not sent (refused, or dropped by a Stop), so no turn answers it. Send it again with ${SEND_TOOL}, or read what it has said with ${READ_TOOL}.`
    case 'caller-ended':
      return `Stopped waiting for ${name}: this session's turn ended.`
    case 'closed':
      return `Stopped waiting for ${name}: Orbit is quitting. Its turn goes on; check ${LIST_TOOL} once Orbit is back.`
    case 'still-working': {
      const minutes = Math.round(end.waitedMs / 60_000)
      const waited = minutes >= 1 ? plural(minutes, 'minute', 'minutes') : plural(Math.round(end.waitedMs / 1000), 'second', 'seconds')
      return `${name} is still working. This call waited ${waited}, the longest one call may take here; call ${WAIT_TOOL} with its link to keep waiting.`
    }
    // Asked again at once, a wait would only answer this again: the agent tells the user and ends its turn.
    case 'needs-user':
      return `${name} is ${WAITING[end.reason].toLowerCase()}, which only the user can give, in Orbit${link ? ` (${link})` : ''}. Tell the user, and end your turn unless you have other work; once they have answered, ${WAIT_TOOL} gets its reply.`
    case 'ended': {
      const { run, reply } = end
      const how =
        run.status === 'failed'
          ? `${name} failed${run.error ? `: ${run.error}` : ''}.`
          : run.status === 'interrupted'
            ? `${name} was stopped before it finished its turn.`
            : `${name} finished its turn.`
      return reply ? `${how} Its reply (${THEIR_WORDS}):\n\n${reply}` : `${how} It gave no reply.`
    }
  }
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

/**
 * The side sessions under run `runId` (it started them, or Chad did from its thread view), oldest first, as
 * list_side_sessions says them; first, the session that started it, when Orbit runs that one, since it may send there too.
 */
export function listSideSessions(db: DatabaseSync, runId: string): string {
  const now = Date.now()
  const caller = callingRun(db, runId)
  const starter = starterOf(db, caller)
  const startedBy = starter
    ? `This session was started by "${runDisplayTitle(starter)}" (${starter.provider}): ${sessionLink(starter.provider, starter.nativeRef)}. ${SEND_TOOL} and ${WAIT_TOOL} take its link too.\n\n`
    : ''
  const runs = listChildRuns(db, sessionRefKey(caller.provider, caller.nativeRef))
  if (!runs.length) return `${startedBy}This session has no side sessions.`
  const ids = runs.map((r) => r.id)
  const [open, replies] = [openPendingKinds(db, ids), finalAnswers(db, ids)]
  return startedBy + runs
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

/**
 * Reads what these sessions' records used up to now into the store (SessionWatcher.readUsage); rejects with why it
 * could not.
 */
export type ReadUsage = (sessions: readonly SessionRef[]) => Promise<void>

/** The sessions under a session, each once by key (sessionsUnder), with the run that stands for it when Orbit started it. */
type Side = SessionRef | (Omit<SessionRef, 'nativeRef'> & { nativeRef: string | null; run: Run })

/**
 * The cost of run `runId`'s session and every session under it, at any depth (its card's family, seen from it), as
 * session_cost says it: what its composer and card say on hover (costLines), "$0.00 at API prices" when that says
 * nothing (nothing spent, nothing unpriced), then how many side sessions it covers, if any. Their records are read up
 * to now first (`readUsage`, one bounded read), so the figure has the turn the agent is in; a record that read does not
 * finish leaves it a sum so far, and a read short of the records (it rejects with why) makes it one too, the reason said
 * last in general words (the scan logs the detail). Each session counts once, as its card row does (runCost for a run, rowCost for an outside one), and only these
 * sessions are priced (costOfSession), never the whole history.
 */
export async function sessionCostText(db: DatabaseSync, runId: string, readUsage: ReadUsage): Promise<string> {
  const run = callingRun(db, runId, COST_REFUSALS)
  const own = sessionRefKey(run.provider, run.nativeRef)
  const { runs, outside } = sessionsUnder(db, own)
  // Each side session once: a run of its own session by its key, one with no session yet by its run.
  const sides = new Map<string, Side>()
  for (const r of runs) {
    const key = r.nativeRef ? sessionRefKey(r.provider, r.nativeRef) : r.id
    if (key !== own && !sides.has(key)) sides.set(key, { provider: r.provider, nativeRef: r.nativeRef, run: r })
  }
  for (const ref of outside) {
    const key = sessionRefKey(ref.provider, ref.nativeRef)
    if (!sides.has(key)) sides.set(key, ref)
  }
  const refs = [run, ...sides.values()].flatMap(({ provider, nativeRef }) => (nativeRef ? [{ provider, nativeRef }] : []))
  const failed = await readUsage(refs).then(
    () => false,
    () => true,
  )
  const priced = (provider: Provider, nativeRef: string | null) => (nativeRef ? costOfSession(db, provider, nativeRef) : NONE_PRICED)
  const sideCosts = [...sides.values()]
    .map((s) => ('run' in s ? runCost(priced(s.provider, s.nativeRef), s.run) : rowCost(priced(s.provider, s.nativeRef), s.provider, s.nativeRef)))
    .filter((c) => c !== undefined)
  const ownCost = rowCost(priced(run.provider, run.nativeRef), run.provider, run.nativeRef)!
  const cost = failed ? { ...ownCost, partial: true } : ownCost
  const partial = [cost, ...sideCosts].some((c) => c.partial)
  const lines = costLines(cost, sideCosts)
  if (!lines.length) lines.push(`${formatUsd(0)} at API prices${partial ? ' so far' : ''}`)
  if (sideCosts.length) lines.push(`This session and its ${sideCosts.length} side session${sideCosts.length === 1 ? '' : 's'}.`)
  // The text goes into a shared ticket: why the read fell short stays in Orbit's log (the scan logged each failure), as
  // it names local paths and session ids.
  if (failed) lines.push('Some of its records could not be read, so this is a figure so far.')
  // A figure with no dollars in it ("Cost not known for ...") carries no "so far" of its own: said apart.
  else if (partial && !lines[0]!.includes(' so far')) lines.push('Some of its records are still being read, so this may change.')
  return lines.join('\n')
}

const NONE_PRICED: ReadonlyMap<string, SessionCost> = new Map()

const GRAPHEMES = new Intl.Segmenter()

const NOTIFY_REFUSALS: Refusals = {
  unknown: 'Orbit has no record of this session, so it cannot notify the user for it',
  starting: 'This session is still starting, so Orbit cannot notify the user for it yet',
}

/** A notify argument as text: trimmed, '' when absent (or null) or blank, refused when not text or past `max` characters (graphemes, as the user sees them). */
function noticeText(value: unknown, name: string, max: number): string {
  if (value != null && typeof value !== 'string') throw new Error(`${name} must be text`)
  const text = trimmedText(value) ?? ''
  // Text never has more graphemes than UTF-16 units, so only longer text is counted, and only up to one past `max`.
  if (text.length > max) {
    let count = 0
    for (const _ of GRAPHEMES.segment(text)) if (++count > max) throw new Error(`${name} is longer than ${max} characters; shorten it`)
  }
  return text
}

/** Notifies the user for run `runId`'s session (the notify tool): a notification that opens the session when clicked. */
export async function notifyFromSession(db: DatabaseSync, runId: string, args: Record<string, unknown>, show: ShowNotice): Promise<string> {
  const title = noticeText(args['title'], 'title', NOTICE_TITLE_CHARS)
  if (!title) throw new Error('title is required: what happened, in a few words')
  const body = noticeText(args['body'], 'body', NOTICE_BODY_CHARS)
  const run = callingRun(db, runId, NOTIFY_REFUSALS)
  const outcome = await show({ title, body, session: runDisplayTitle(run), link: sessionLink(run.provider, run.nativeRef) })
  if (outcome === 'waiting') {
    return 'Orbit sent the notification, but macOS has not shown it yet: it may be asking the user to allow notifications from ' +
      'Orbit. Once shown, clicking it opens this session in Orbit.'
  }
  return 'Notified the user. Clicking the notification opens this session in Orbit.'
}

const NO_NOTICES: ShowNotice = () => Promise.reject(new Error('Orbit cannot show notifications in this launch'))

/**
 * The tools for the MCP server, bound to Orbit's sessions; session_cost reads usage through `readUsage`, and notify
 * shows its notification through `show`.
 */
export function sessionToolHandlers(deps: SessionsDeps, readUsage: ReadUsage, waits: TurnWaits, show: ShowNotice = NO_NOTICES): SessionToolHandlers {
  const oneAtATime = serialByKey<string>()
  return {
    start: (runId, args, signal) => startSideSession(deps, waits, oneAtATime, runId, args, signal),
    send: (runId, args, signal) => sendToSession(deps, waits, oneAtATime, runId, args, signal),
    wait: (runId, args, signal) => waitForSession(deps, waits, runId, args, signal),
    // Only a session Orbit runs reads others: a call from a run Orbit has no record of is refused, as every tool's is.
    read: async (runId, args) => {
      if (!getRun(deps.db, runId)) throw new Error('Orbit has no record of this session, so it cannot read sessions for it')
      return readSessionText(deps, args)
    },
    list: async (runId) => listSideSessions(deps.db, runId),
    cost: (runId) => sessionCostText(deps.db, runId, readUsage),
    notify: (runId, args) => notifyFromSession(deps.db, runId, args, show),
  }
}
