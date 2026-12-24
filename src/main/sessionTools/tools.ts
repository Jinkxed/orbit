/**
 * What the `orbit` MCP server's tools do (mcp.ts): a session Orbit runs starts side sessions under itself, as the
 * thread view's + does, lists the ones it started, and says what it and they cost. A side session starts on its
 * parent's provider, model, effort, speed and folder, picked again by the + button's rule (choiceForModel) when the
 * agent names another provider or model (any provider), and always on its parent's permission profile and within the
 * folders it reaches, a project the user explicitly requested, or an Orbit-created Scratch workspace.
 */
import { realpath } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { reportingTool } from '../../shared/capabilities'
import { connectorRestriction, effectiveTrackerPolicy, REFUSAL, reportingBlock, UNKNOWN_TRACKER_SCOPE } from '../tickets/policy'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { assertEffort, choiceForModel, findModel, type ModelInfo, startingChoice } from '../../shared/models'
import { resolveModelName } from '../../shared/modelNames'
import { runDisplayTitle, runState, runTurnLive } from '../../shared/runs'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { isActive, openKinds, runWorking } from '../../shared/status'
import { PARENT_NOT_STARTED } from '../../shared/thread'
import { type CliProvider, isCliProvider, type Provider, type Run } from '../../shared/types'
import { type OrbitLink, runLink, sessionLink } from '../../shared/orbitLinks'
import { plural } from '../../shared/text'
import { errorMessage } from '../../shared/errors'
import { hasManagedReview } from '../managedRequests'
import { isInside, realOrSelf } from '../paths'
import { mayTouchInBackground } from '../backgroundAccess'
import { tooBroad } from '../approvals/protocol'
import { belowWorktree, inDataRoot, isProtectedAt, isProtectedFolder } from '../protectedPaths'
import { FENCED_PROVIDERS, FOLDER_FENCE } from './fence'
import { serialByKey } from '../serial'
import { HeldElsewhereError, heldElsewhere, sendInOrbit, type SessionsDeps, startSession } from '../sessions'
import { stmt } from '../store/db'
import { savedAgentDefault } from '../agents'
import { noteShiftWorker } from '../store/shifts'
import { finalAnswerSince, finalAnswers, getRun, lastEventSeq, lastMessageSeq, listChildRuns, newestRunOf, openDelivery, openPendingKinds, parentOf } from '../store/runs'
import { costOfSession, rowCost, runCost } from '../store/costs'
import type { SessionRef } from '../store/scans'
import { costLines, formatUsd, type SessionCost } from '../../shared/cost'
import { LIST_TOOL, READ_TOOL, SEND_TOOL, START_TOOL, WAIT_TOOL, NOTICE_BODY_CHARS, NOTICE_TITLE_CHARS, UPDATE_RESTART_TOOL, UPDATE_STATUS_TOOL, type SessionToolHandlers } from './mcp'
import { folderHolds, parseSessionLink, type ReadScope, readSessionText, THEIR_WORDS } from './read'
import { standing, WAITING } from './standing'
import type { TurnWaits, WaitEnd } from './waits'
import { oneDiscoveryPerAction } from '../skills/discover'
import { assertNotWorker, authorizeWorker, isDelegatedWorker } from './delegation'
import { namedHandoff, requestedSession } from './handoff'
import { currentComposerRequest, directedChildGuard, directedStart, resolveChildProject, userChosenModel, userNamedModel, type UserWords, userWords } from './directedChild'
import { waitBudgetMs } from './launch'
import type { Reminders } from '../reminders'
import { noticeText, type ShowNotice } from '../notices'
import { assertNotStopped } from '../providers/types'
import { assertFolder } from '../supervisor'
import { type ScratchResult, inputPaths, prepareScratch, revision, scratchResult, verifyWorkspace, workspaceFor } from './scratch'
import { checkWorktree, isChildWorktree } from './worktree'
import type { Updater } from '../updater'

/** The most side sessions one card may have running at once, at any depth: a session that starts more is refused. */
export const MAX_LIVE_SIDE_SESSIONS = 8

/** The most of a side session's latest reply the list shows; the rest is one open of its link away. */
export const REPLY_CHARS = 2000

const CONNECTOR_REQUIREMENT = /^connector\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/

/** What the agent passed to start_side_session, checked. */
interface StartArgs {
  prompt: string
  provider?: CliProvider
  model?: string
  folder?: string
  scratch: boolean
  inputs: string[]
  requiredCommands: string[]
  requiredCapabilities: string[]
  wait: boolean
}

function parseStartArgs(args: Record<string, unknown>): StartArgs {
  const { prompt, provider, model, folder } = args
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required: the session\'s whole task')
  if (provider !== undefined && !isCliProvider(provider)) throw new Error(`provider must be one of claude, codex or gemini, not ${JSON.stringify(provider)}`)
  if (model !== undefined && (typeof model !== 'string' || !model)) throw new Error('model must be a model id')
  if (folder !== undefined && (typeof folder !== 'string' || !folder.trim() || folder.includes('\0'))) {
    throw new Error('folder must be an absolute path or a recent project’s name')
  }
  const { workspace = 'project' } = args
  if (workspace !== 'project' && workspace !== 'scratch') throw new Error('workspace must be project or scratch')
  if (workspace === 'scratch' && folder !== undefined) throw new Error('Omit folder for a Scratch workspace')
  if (workspace !== 'scratch' && args.inputs !== undefined) throw new Error('inputs require a Scratch workspace')
  const requiredCapabilities = requirementNames(args.requiredCapabilities, 'requiredCapabilities')
  if (requiredCapabilities.some((name) => /^connector(?:\.|$)/i.test(name) && !CONNECTOR_REQUIREMENT.test(name))) {
    throw new Error('Use connector.<service>.<operation> with lowercase names in requiredCapabilities, for example connector.linear.read.')
  }
  return {
    scratch: workspace === 'scratch', inputs: inputPaths(args.inputs),
    prompt, provider, model, folder, wait: parseWait(args),
    requiredCommands: requirementNames(args.requiredCommands, 'requiredCommands'),
    requiredCapabilities,
  }
}

/** Explicit declarations only: prose can mention a command or capability without requiring it. */
function requirementNames(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 16 || Array.from(value).some((name) => typeof name !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/.test(name))) {
    throw new Error(`${field} must be a list of up to 16 names without paths or arguments`)
  }
  return [...new Set<string>(value)]
}

/** The `wait` flag start and send take: false when absent. */
function parseWait(args: Record<string, unknown>): boolean {
  const { wait = false } = args
  if (typeof wait !== 'boolean') throw new Error('wait must be true or false')
  return wait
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
function sessionsUnder(db: DatabaseSync, top: string, limit = Infinity) {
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
  const readLimit = () => Number.isFinite(limit) ? limit - runs.length - outside.length + 1 : -1
  while (stack.length) {
    const key = stack.pop()!
    for (const child of listChildRuns(db, key, readLimit())) {
      if (runs.length + outside.length === limit) return { runs, outside, keys: visited, truncated: true }
      runs.push(child)
      visit(child.nativeRef && sessionRefKey(child.provider, child.nativeRef))
    }
    for (const child of outsideChildren(db, key, readLimit())) {
      if (runs.length + outside.length === limit) return { runs, outside, keys: visited, truncated: true }
      if (visit(sessionRefKey(child.provider, child.nativeRef))) outside.push(child)
    }
  }
  return { runs, outside, keys: visited, truncated: false }
}

/** The folders of the session `key`: its newest run's folder and extra folders, else the outside session's folder. */
function foldersOf(db: DatabaseSync, key: string): string[] {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return []
  const run = newestRunOf(db, card.provider, card.nativeRef)
  if (run) return [run.folder, ...run.extraFolders]
  const outside = stmt(db, 'SELECT folder FROM external_sessions WHERE provider = ? AND native_ref = ?').get(card.provider, card.nativeRef) as { folder: string | null } | undefined
  return outside?.folder ? [outside.folder] : []
}

/**
 * What `run` may read with read_session on its own (ReadScope): the sessions on its card, the thread a shift item was
 * added from (the user linked the two by adding it), the sessions in its folders, and those named in the user's own
 * message that began its turn (userWords: typed, pasted or a suggested reply sent from Orbit's composer).
 */
function readScope(db: DatabaseSync, home: string, run: Run): ReadScope {
  const homes = [home, realOrSelf(home)]
  const sessions = new Set<string>()
  let folders = [run.folder, ...run.extraFolders]
  if (run.nativeRef) {
    const top = topOf(db, run)
    for (const key of sessionsUnder(db, top).keys) sessions.add(key)
    // A side session's folder is the agent's choice, not the user's: of its folders, only those its card's top session
    // holds (the one the user started) count, so starting a side session elsewhere never widens what it reads.
    if (top !== sessionRefKey(run.provider, run.nativeRef)) {
      // As written and resolved: Orbit resolves a side session's folder through symlinks when it starts one.
      const chosen = foldersOf(db, top).flatMap((root) => [root, ...(mayTouchInBackground(root) ? [realOrSelf(root)] : [])])
      folders = folders.filter((folder) => chosen.some((root) => folderHolds(root, folder, homes)))
    }
    const sources = stmt(db, `SELECT s.provider, s.native_ref FROM shift_items i JOIN runs w ON w.id = i.run_id
      JOIN runs s ON s.id = i.source_run_id WHERE w.provider = ? AND w.native_ref = ? AND s.native_ref IS NOT NULL`)
      .all(run.provider, run.nativeRef) as { provider: Provider; native_ref: string }[]
    for (const s of sources) sessions.add(sessionRefKey(s.provider, s.native_ref))
  } else if ((stmt(db, 'SELECT parent_ref FROM runs WHERE id = ?').get(run.id) as { parent_ref: string | null } | undefined)?.parent_ref) {
    folders = [] // A side session with no provider session yet has no card to check its folders against.
  }
  const said = userWords(db, run)?.texts[0]
  return { runId: run.id, sessions, folders, homes, ...(said ? { said } : {}) }
}

/**
 * Whether a side session takes one of its card's places under MAX_LIVE_SIDE_SESSIONS: while its turn is live, as the
 * board judges it (runTurnLive: one Orbit drives while its process runs, however quiet; one Orbit only observes until
 * the board shows it stopped), whether it works or waits on the user; between turns, while work it started goes on
 * (runWorking). No clock frees it: one that is wedged holds its place until it is stopped, and the refusal names it.
 */
const holdsPlace = (child: Run, now: number): boolean => (isActive(child.status) ? runTurnLive(child, now) : runWorking(child, now))

/** The outside sessions Orbit lists that were started under the session `key`. */
function outsideChildren(db: DatabaseSync, key: string, limit = -1): SessionRef[] {
  const card = parseCardKey(key)
  if (card?.kind !== 'session') return []
  const rows = stmt(db, 'SELECT native_ref FROM external_sessions WHERE provider = ? AND parent_ref = ? ORDER BY rowid LIMIT ?').all(card.provider, card.nativeRef, limit) as { native_ref: string }[]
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
 * - Outside it, a Claude side session of a Claude parent (another repo, another worktree), or, when starting a session, a
 *   fenced one whose caller decides (outsideFence): directedStart, a project the user named or one they approve.
 *   Exclude the home folder, its ancestors and protected locations either way.
 * - Never a protected location (.git, agent settings, CI and the like) below the parent's folder either: edits there ask
 *   the user, and from inside one its name would no longer be in the path those checks read.
 * Independent parents also check the absolute path, even when the caller itself is in a protected folder.
 */
async function childFolder(
  parent: Pick<Run, 'provider' | 'folder' | 'permissionProfile'> & { nativeRef: string },
  childProvider: Provider,
  requested: string | undefined,
  home: string,
  mode: 'send' | 'side' | 'shift' | 'parent' = 'send',
): Promise<{ folder: string; outsideFence?: Error; sameFolder?: boolean }> {
  if (mode !== 'shift' && mode !== 'parent' && parent.permissionProfile === 'full') return { folder: requested ?? parent.folder }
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
  const refuse = (why: string) => new Error(`${why} ${mode === 'parent'
    ? 'Choose another project for the new parent session.' : startItYourself(parent, named)}`)
  const protectedTarget = () => isProtectedAt(target, belowWorktree(target.split(sep).filter(Boolean)))
  const broad = tooBroad(target, await realpath(home).catch(() => home))
  if (mode === 'parent' && broad) throw new Error('Choose a project folder other than the home folder or its ancestors.')
  if (root !== null && isInside(root, target)) {
    if (broad && FOLDER_FENCE[childProvider] && !FOLDER_FENCE[parent.provider]) {
      throw refuse(`${named} is the home folder or above it, and ${FOLDER_FENCE[childProvider]}.`)
    }
    const parts = relative(root, target).split(sep)
    const protectedRoot = mode === 'parent' ? protectedTarget() : inDataRoot(target)
    if (protectedRoot || (isProtectedFolder(parts) && !(await isChildWorktree(root, parts)))) throw refuse(protectedWhy(named))
    return { folder: target, sameFolder: root === target }
  }
  if (mode === 'shift') throw new Error('Shift workers must use the shift workspace.')
  const outsideFence = fenced && refuse(`A side session started by, or running on, ${FENCED_PROVIDERS} works only in this session's folder (${parent.folder}) or inside it, since ${fenced}.`)
  if (outsideFence && mode === 'send') throw outsideFence
  if (broad) throw refuse(`${named} is the home folder or above it, too wide a reach for a side session an agent starts.`)
  if (protectedTarget()) throw refuse(protectedWhy(named))
  // The folder as checked, so a link swapped in after the check cannot move the side session elsewhere.
  return { folder: target, ...(outsideFence && { outsideFence }) }
}

const protectedWhy = (folder: string) =>
  `${folder} is, or leads into, a protected location (git, agent settings, CI, shell or launch config; edits there ask the user) or Orbit's own data, so a session cannot start there.`

/**
 * The provider, model, effort and speed a side session starts on: the parent's own when the agent names none (a model
 * Orbit no longer lists gives way to its provider's starting model), else the named model, read as people name models
 * (resolveModelName: an id, a family for its newest model, a provider for its newest top one; its provider, when none
 * is named), or for another provider named alone, the model the user's newest message naming one of its models names
 * (userChosenModel), else its starting model (startingChoice: the Settings default when it is that provider's), picked
 * from the parent's as the + button does (choiceForModel: effort carries when the model takes it, to another
 * provider's too, fast when the model offers it).
 */
function childChoice(db: DatabaseSync, parent: Run, args: Pick<StartArgs, 'provider' | 'model'>, words: UserWords | undefined) {
  let model: ModelInfo | undefined
  if (args.model !== undefined) model = resolveModelName(args.model, args.provider, parent.provider)
  const provider = args.provider ?? model?.provider ?? parent.provider
  if (PROVIDER_TRAITS[provider].oneConversation) throw new Error('A side session runs on claude, codex or gemini, never the dot')
  if (!model && words && provider !== parent.provider) model = userChosenModel(words, provider)
  if (!model) {
    const saved = savedAgentDefault(db)
    const starting = (p: Provider) => startingChoice(p, saved?.model.provider === p ? saved.saved : null).model
    const own = provider === parent.provider ? findModel(parent.model, provider) : undefined
    const id = starting(provider)
    model = own ?? findModel(id, provider)
    if (!model) throw new Error(`${id} is not a ${provider} model Orbit knows`)
  }
  return choiceForModel(model.id, parent.fast, parent, provider)
}

/** A user handoff creates a new card. It neither occupies a worker slot nor reports back to the caller. */
async function startParentSession(
  deps: SessionsDeps, caller: Run & { nativeRef: string }, words: UserWords, raw: Record<string, unknown>, signal?: AbortSignal,
): Promise<string> {
  const { db } = deps
  if (stmt(db, 'SELECT 1 FROM parent_session_starts WHERE request_run_id = ? AND request_seq = ?').get(caller.id, words.seq)) {
    throw new Error('This request already started a parent session. Check the Orbit board.')
  }
  if (Object.keys(raw).some((key) => !['prompt', 'model', 'provider', 'effort', 'folder'].includes(key))) {
    throw new Error('A parent session takes only prompt, model, provider, effort and folder.')
  }
  const args = parseStartArgs(raw)
  const choice = childChoice(db, caller, args, words)
  if (raw.effort !== undefined) {
    if (typeof raw.effort !== 'string') throw new Error('effort must be a reasoning level')
    assertEffort(choice.model, raw.effort, choice.provider)
    choice.effort = raw.effort
  }
  const requested = args.folder === undefined ? undefined : resolveChildProject(db, args.folder, deps.home)
  // Even a full-access session must use a real project for a new independent card.
  const { folder, sameFolder } = await childFolder(caller, choice.provider, requested, deps.home, 'parent')
  assertFolder(folder)
  const directed = await directedStart(db, caller, choice, words, {
    folder, given: args.folder, home: deps.home, prompt: args.prompt, worker: false, lifetimeMs: budgetOf(caller),
    topLevel: true, sameFolder,
  }, signal)
  await checkWorktree(folder)
  directed.guard()
  const run = await oneDiscoveryPerAction(() => startSession(deps, {
    ...choice, folder, permissionProfile: caller.permissionProfile, text: args.prompt, images: [],
  }, undefined, directed.claim, signal, directed.guard)).catch((error: unknown) => {
    directed.releaseBeforeCreate()
    throw error
  })
  const link = runLink(run)
  if (run.status === 'failed') throw new Error(`The parent session did not start: ${run.error ?? 'its CLI failed to start'}`)
  if (!link || openDelivery(db, run.id) || run.stopping || run.status === 'interrupted') {
    throw new Error(`The parent session may not have received its task. Check ${link ?? 'the Orbit board'} before trying again.`)
  }
  return `Started parent session "${runDisplayTitle(run)}" on ${run.provider} (${run.model}) in ${run.folder}. It has its own card in Orbit. Link: ${link}`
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
  launchFailures: Map<string, string>,
  runId: string,
  raw: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<string> {
  const arrived = Date.now()
  const args = parseStartArgs(raw)
  const connectorRequirements = args.requiredCapabilities.filter((name) => name.startsWith('connector.'))
  const parent = callingRun(deps.db, runId)
  const shift = !!stmt(deps.db, 'SELECT 1 FROM shift_items WHERE run_id = ?').get(parent.id)
  // The user's request this turn, while they began the live turn: naming a model and a project there approves them.
  const words = shift ? undefined : userWords(deps.db, parent)
  const choice = childChoice(deps.db, parent, args, words)
  const userNamed = !!words && userNamedModel(words, choice)
  const requested = args.folder === undefined ? undefined : resolveChildProject(deps.db, args.folder, deps.home)
  const key = JSON.stringify([parent.provider, parent.nativeRef, choice.provider, choice.model, args.scratch ? 'scratch' : resolve(requested ?? parent.folder)])
  let requirements = ''
  const child = await withLaunchRecovery(launchFailures, key, signal, async () => {
    // A model the user named is an ordinary side session whatever role the agent gave: delegation's policy is for
    // the agent's own choices.
    let access: ReturnType<typeof authorizeWorker> = null
    if (userNamed) assertNotWorker(deps.db, parent.id)
    else access = authorizeWorker(deps.db, parent, choice, raw.role, deps, signal)
    if (access && !args.model) throw new Error('Automatic delegation requires an explicit eligible model.')
    if (access && shift && args.scratch) throw new Error('Shift workers must use the shift workspace.')
    const project = args.scratch ? null : await childFolder(parent, choice.provider, requested, deps.home, shift && access ? 'shift' : 'side')
    const requiresReporting = args.requiredCapabilities.some(reportingTool)
    const checkRequirements = requiresReporting || connectorRequirements.length > 0
    const checkTracker = () => {
      if (!checkRequirements) return
      const current = stmt(deps.db, 'SELECT provider, native_ref FROM runs WHERE id = ?').get(runId)
      if (!current || !isCliProvider(current.provider) || current.provider !== parent.provider || current.native_ref !== parent.nativeRef) {
        throw new Error(UNKNOWN_TRACKER_SCOPE)
      }
      const restriction = connectorRestriction(deps.db, { provider: current.provider, nativeRef: parent.nativeRef },
        runId, parent.folder, project?.folder ?? null)
      if (restriction && (requiresReporting || connectorRequirements.some(name => {
        const [, service, operation] = name.split('.')
        return restriction.blocks(service!, operation)
      }))) throw new Error(restriction.note)
      if (requiresReporting) {
        const block = reportingBlock(deps.db, effectiveTrackerPolicy(deps.db, project?.folder ?? null, null))
        if (block) throw new Error(block)
      }
    }
    checkTracker()
    const directed = project?.outsideFence
      ? await directedStart(deps.db, parent, choice, words, {
        folder: project.folder, given: args.folder, home: deps.home, prompt: args.prompt, worker: !!access, lifetimeMs: budgetOf(parent), topLevel: false,
      }, signal)
      : undefined
    // Preserve the directed launch hooks and revalidate through provider preparation and first delivery.
    const guard = checkRequirements ? Object.assign((dispatch?: boolean) => {
      checkTracker()
      directed?.guard(dispatch)
    }, directed?.guard, { requiresFreshInputs: true }) : directed?.guard
    // Reject impossible requests before copying any Scratch inputs. Launch still checks the live binding.
    if (args.scratch && args.requiredCapabilities.length)
      deps.supervisor.checkSideCapabilities?.(choice.provider, args.requiredCapabilities)
    const scratch = args.scratch ? await prepareScratch(parent, args.prompt, args.inputs) : null
    const launch = async () => {
      const input = {
        ...choice,
        ...(access ? { fast: false } : {}),
        folder: scratch?.folder ?? project!.folder,
        permissionProfile: parent.permissionProfile,
        text: scratch?.text ?? args.prompt,
        images: [],
        parent: { ref: { type: 'run', id: runId }, fork: false },
      }
      assertNotStopped(signal)
      assertFolder(input.folder)
      await checkWorktree(input.folder)
      requirements = await deps.supervisor.checkSideLaunch?.(choice.provider, args.requiredCommands, args.requiredCapabilities) ?? ''
      assertNotStopped(signal)
      const top = topOf(deps.db, parent)
      let started: Promise<Run> | null = null
      // Only the launch shares one skill discovery pass. A wait after it does not.
      return await oneDiscoveryPerAction(async () => {
        await oneAtATime(top, () => new Promise<void>((written) => {
          assertRoomUnder(deps.db, top, undefined, access ? { run: parent, concurrent: access.limits.concurrent } : undefined)
          assertNotStopped(signal)
          started = startSession(deps, input, undefined, (run) => {
            stmt(deps.db, 'UPDATE runs SET agent_started = 1 WHERE id = ?').run(run.id)
            if (access) {
              const current = authorizeWorker(deps.db, callingRun(deps.db, runId), choice, raw.role, deps, signal)
              if (current?.turnSeq !== access.turnSeq) throw new Error('The request changed before the worker started.')
              stmt(deps.db, 'INSERT INTO delegation_workers(run_id, lead_id, seq, role) VALUES (?, ?, ?, ?)').run(run.id, runId, access.seq, access.role)
              noteShiftWorker(deps.db, runId, run.id)
            }
            directed?.claim(run)
            scratch?.claim(deps.db, run)
            written()
          }, signal, guard, undefined, connectorRequirements)
          started.then(() => written(), () => written())
        }))
        return started!
      })
    }
    const launched = await launch().catch((error: unknown) => {
      directed?.releaseBeforeCreate()
      throw error
    }).finally(() => scratch?.discard())
    if (launched.status === 'failed') throw new Error(`The side session did not start: ${launched.error ?? 'its CLI failed to start'}`)
    const undelivered = openDelivery(deps.db, launched.id)
    if (undelivered?.event.resend === 'fresh') throw new Error('The side session was stopped before its task was sent, so nothing reached it')
    if (undelivered) throw new Error(`The side session may not have received its task; check ${LIST_TOOL} before starting it again`)
    return launched
  })
  const link = runLink(child)
  const where = link ? ` Link: ${link}` : ''
  // Delivered, then stopped (or being stopped) at once: it got its task, but may not be working on it.
  const stopped = child.status === 'interrupted' || child.status === 'starting' || child.stopping ? ` A Stop was made on it as it started; check ${LIST_TOOL} for where it stands.` : ''
  const said = `Started side session "${runDisplayTitle(child)}" on ${child.provider} (${child.model}) in ${child.folder}. It runs on its own and shows under this session in Orbit.${where}${stopped}${requirements}`
  if (!args.wait) return said
  return `${said}\n\n${await waitedText(deps.db, waits, parent, child, 0, arrived, signal)}`
}

async function withLaunchRecovery(failures: Map<string, string>, key: string, signal: AbortSignal | undefined, launch: () => Promise<Run>): Promise<Run> {
  try {
    const child = await launch()
    failures.delete(key)
    return child
  } catch (err) {
    if (signal?.aborted) throw err
    const reason = errorMessage(err)
    if (reason === REFUSAL || reason === UNKNOWN_TRACKER_SCOPE) throw err
    const repeated = failures.get(key) === reason
    failures.delete(key)
    failures.set(key, reason)
    if (failures.size > 128) failures.delete(failures.keys().next().value!)
    if (!repeated) throw err
    throw new Error(`${reason}\n\nThe same launch failed again. Resolve the reported blocker before trying again. If a previous attempt may have reached a side session, check ${LIST_TOOL} for it first.`)
  }
}

/**
 * Refuses a start or send that would put more than MAX_LIVE_SIDE_SESSIONS to work under card `top`, naming every one
 * running there. A send's `sendingTo` takes no new place when it holds one already, or when it is the card's top
 * session, which is never one of its side sessions.
 */
function assertRoomUnder(
  db: DatabaseSync, top: string, sendingTo?: Pick<Run, 'id' | 'provider' | 'nativeRef'>, lead?: { run: Run & { nativeRef: string }; concurrent: number }, privateCard = false,
): void {
  if (sendingTo && sessionRefKey(sendingTo.provider, sendingTo.nativeRef ?? '') === top) return
  const live = liveUnder(db, top)
  if (live.some((r) => r.id === sendingTo?.id)) return
  if (lead) {
    // A thread-sourced shift is nested under the source card. Its own lead and sibling shifts aren't its workers.
    const key = sessionRefKey(lead.run.provider, lead.run.nativeRef)
    const { concurrent } = lead
    if ((key === top ? live : liveUnder(db, key)).length >= concurrent) {
      throw new Error(`${concurrent === 1 ? 'A worker is' : `${concurrent} workers are`} already running, the most at once. Wait for a worker to finish first.`)
    }
  }
  if (live.length < MAX_LIVE_SIDE_SESSIONS) return
  if (privateCard) throw new Error('That session’s card already has the maximum number of running side sessions.')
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
async function waitedText(db: DatabaseSync, waits: TurnWaits, parent: Run, child: Run, afterSeq: number, arrived: number, signal: AbortSignal | undefined): Promise<string> {
  const end = await waits.wait(parent.id, child.id, afterSeq, Math.max(0, arrived + budgetOf(parent) - Date.now()), signal)
  const result = end.kind === 'ended' ? await scratchResult(db, parent, end.run) : undefined
  const answer = outcomeText(end.kind === 'still-working' ? { ...end, waitedMs: Date.now() - arrived } : end, child)
  return result ? `${result.text}\n\n${answer}` : answer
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

type LinkedRun = Run & { nativeRef: string }
interface Reach {
  target: LinkedRun
  starter: boolean
  handoff?: NonNullable<ReturnType<typeof namedHandoff>>
  message?: number
}

function familyTarget(db: DatabaseSync, caller: LinkedRun, ref: OrbitLink): Reach | undefined {
  const named = (r: Run | null): r is LinkedRun => r !== null && r.provider === ref.provider && r.nativeRef === ref.ref
  const child = listChildRuns(db, sessionRefKey(caller.provider, caller.nativeRef)).findLast(named)
  if (child) return { target: child, starter: false }
  const starter = starterOf(db, caller)
  if (named(starter)) return { target: starter, starter: true }
}

/** Direct relatives can always address each other. Other sends need a current
 * request, and a wait needs the receipt of that exact send in the same turn. */
function reachable(db: DatabaseSync, waits: TurnWaits, caller: LinkedRun, address: unknown, action: 'send' | 'wait'): Reach {
  if (typeof address !== 'string' || !address.trim()) throw new Error('session is required. Give the session’s Orbit link.')
  const link = address.trim()
  const parsed = link.includes('://') ? parseSessionLink(link) : undefined
  const family = parsed && familyTarget(db, caller, parsed)
  if (family) return family

  const request = currentComposerRequest(db, caller)
  if (request) {
    const sent = waits.handoff(caller.id, request.turnSeq)
    if (action === 'wait' && parsed && sent) {
      const target = newestRunOf(db, parsed.provider, parsed.ref)
      if (target?.nativeRef && sent.target === target.id && sent.message === lastMessageSeq(db, target.id)) {
        return { target: target as LinkedRun, starter: false, message: sent.message }
      }
    }
    if (action === 'send' && !sent) {
      const requested = requestedSession(db, request, link)
      if (requested) {
        const { target } = requested
        const relative = !parsed && familyTarget(db, caller, { provider: target.provider, ref: target.nativeRef })
        if (relative) return relative
        const handoff = namedHandoff(db, caller, requested)
        if (handoff) return { target, starter: false, handoff }
      }
    }
  }
  if (!parsed) throw new Error('Ask the user to send the request with the exact Orbit session link. The title must be unique and match their request.')
  throw new Error(
    `${link} is neither one of this session's side sessions nor the session that started it. For another session, ask the user to say “Send this to <orbit:// link>” in the composer. One send per request. Only wait for a message sent this turn.`,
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
 * Sends a follow-up to a side session, its starter, or a session the user explicitly addressed, as
 * the user's reply from its thread view would, so a draft, review and revise loop stays one conversation per agent and
 * either end can take the next turn. A message to the starter says which side session sent it. The guards a start has
 * hold here too: the card's cap of live side sessions (the card's own top session takes no place), a session reaching
 * no further than its caller unless it is the exact project child the user authorized, never into a turn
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
  const { target, starter, handoff } = reachable(deps.db, waits, caller, raw['session'], 'send')
  const name = `"${runDisplayTitle(target)}"`
  // What the caller does instead of a send refused for its target's reach: to its starter, its final answer (which a
  // wait on it returns) carries what it would have said.
  const instead = starter ? STARTER_INSTEAD : 'Ask the user to reply to it in Orbit.'
  if (target.permissionProfile === 'full' && caller.permissionProfile !== 'full') {
    throw new Error(`${name} runs with full permissions and this session does not, so it cannot send to it. ${instead}`)
  }
  const ownChild = !starter && !handoff
  const scratch = !ownChild ? undefined : workspaceFor(deps.db, caller, target)
  const project = !ownChild ? undefined : directedChildGuard(deps.db, caller, target)
  if (project) assertNotWorker(deps.db, caller.id)
  if (!scratch && raw.inputs !== undefined) throw new Error('inputs require your own Scratch side session')
  const inputs = inputPaths(raw.inputs)
  if (!ownChild) {
    // Neither an upward send nor a direct handoff can extend folder access.
    await childFolder(caller, target.provider, target.folder, deps.home).catch(() => {
      throw new Error(`${name} works in ${target.folder}, further than this session may reach from ${caller.folder}, so it cannot send to it. ${instead}`)
    })
  } else if (project) {
    project()
  } else if (!scratch) {
    await childFolder(caller, target.provider, target.folder, deps.home)
  }
  const top = topOf(deps.db, handoff ? target : caller)
  const link = runLink(target)
  // Attribute messages sent outside the caller’s own children. They carry no composer authority.
  const sender = starter ? 'your side session' : 'Orbit session'
  const text = !ownChild ? `From ${sender} ${JSON.stringify(runDisplayTitle(caller))} (${runLink(caller)}), not from the user:\n\n${prompt}` : prompt
  let afterSeq = 0
  // The send is one action for skill discovery, as Chad's reply is; a wait after it is not.
  await oneDiscoveryPerAction(() =>
    oneAtATime(top, async () => {
      // Its turn running (not only work it left going between turns, which a reply may join, as the user's may), a
      // message still on its way to it, or one waiting on the user, takes no follow-up yet.
      const current = callingRun(deps.db, target.id)
      assertNotWaitedOnBy(waits, caller, current, name)
      const held = waits.held(current)
      if (held === 'working' && handoff) throw new Error(`${name} is still working. Ask the user to retry when it finishes.`)
      if (held === 'working') throw new Error(`${name} is still working on its turn. Call ${WAIT_TOOL} with its link to wait for its reply, then send the follow-up.`)
      if (held) throw new Error(`${name} is ${WAITING[held].toLowerCase()}. Ask the user to answer it in Orbit, then send.`)
      // One that holds a place already (work going on between turns) takes no new one, nor does the card's top session.
      const check = (worker = callingRun(deps.db, current.id)) => {
        const grant = authorizeWorker(deps.db, callingRun(deps.db, runId), worker, undefined, deps, signal, current.id)
        // The supervisor checks before it reopens the worker and again while it delivers the message.
        if (grant && grant.seq !== grant.turnSeq && worker.status !== 'idle' && !isActive(worker.status)) {
          throw new Error('This worker is no longer idle. Handle the repair directly.')
        }
        return grant
      }
      const worker = !handoff && isDelegatedWorker(deps.db, current.id)
      let access: ReturnType<typeof check> = null
      if (!project && !handoff) {
        try {
          access = check(current)
        } catch (error) {
          // A side session on a model the user named in their request this turn takes follow-ups as it took its start,
          // outside delegation's policy; a delegated worker keeps its limits.
          const words = worker ? undefined : userWords(deps.db, callingRun(deps.db, runId))
          if (!words || !userNamedModel(words, current)) throw error
        }
      }
      const guardedWorker = !!access || (!project && worker)
      const checkHandoff = handoff && ((dispatch = false) => {
        signal?.throwIfAborted()
        if (waits.handoff(runId, handoff.turn)) throw new Error('Already sent this handoff.')
        handoff.check(dispatch)
      })
      checkHandoff?.()
      assertRoomUnder(deps.db, top, current, access ? { run: caller, concurrent: access.limits.concurrent } : undefined, !!handoff)
      if (scratch) verifyWorkspace(scratch, current)
      const batch = scratch ? await revision(scratch, caller, text, inputs) : null
      afterSeq = lastEventSeq(deps.db, current.id)
      // Held under the card's lock until it is sent: the run reads running by then, so a start or send meanwhile counts it.
      // Only as a turn Orbit runs: the folder and permission checks above, and the wait below, hold for no other.
      const guard = (dispatch?: boolean) => {
        if (scratch) verifyWorkspace(scratch, callingRun(deps.db, current.id))
        project?.()
        checkHandoff?.(dispatch)
        if (guardedWorker && check()?.turnSeq !== access?.turnSeq)
          throw new Error('The request changed before the follow-up was sent.')
        if (!dispatch) return
        // Codex can still refuse turn/start for another writer. Keep its files staged until acceptance.
        if (current.provider !== 'codex') batch?.deliver?.()
        if (access) stmt(deps.db, 'UPDATE delegation_workers SET corrected = corrected + 1 WHERE run_id = ?').run(current.id)
      }
      guard.requiresFreshInputs = inputs.length > 0 || !!handoff
      guard.beforeResume = checkHandoff ?? project
      if (handoff && signal) guard.resumeSignal = signal
      guard.existingSessionOnly = !!project || !!handoff
      if (handoff) guard.onDispatch = (id: string, seq: number) => {
        waits.handedOff(runId, handoff.turn, id, seq)
        afterSeq = seq - 1
      }
      try {
        await sendInOrbit(deps, current, { text: batch?.text ?? text, images: [] }, guardedWorker || scratch || project || handoff ? guard : undefined)
        if (current.provider === 'codex') batch?.deliver?.()
      } catch (err) {
        if (err instanceof HeldElsewhereError) {
          throw new Error(`${name} cannot take a message from here. ${ELSEWHERE} A message sent from here would go there, and Orbit could not wait for its reply. ${starter || handoff ? instead : 'Start a new side session instead.'}`)
        }
        throw err
      } finally {
        await batch?.discard?.()
      }
    }),
  )
  const sent = `Sent to ${name}${link ? ` (${link})` : ''}.`
  if (handoff && !waits.handoff(runId, handoff.turn)) return sent
  if (!wait) return `${sent} It works on it on its own; call ${WAIT_TOOL} for its reply.`
  return `${sent}\n\n${await waitedText(deps.db, waits, caller, getRun(deps.db, target.id) ?? target, afterSeq, arrived, signal)}`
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
  const { target, message } = reachable(deps.db, waits, caller, raw['session'], 'wait')
  const name = `"${runDisplayTitle(target)}"`
  assertNotWaitedOnBy(waits, caller, target, name)
  // Its turns there never reach Orbit's record of it, so no wait here would see one end.
  if (heldElsewhere(deps, target)) throw new Error(`${name} cannot be waited on from here. ${ELSEWHERE} Read what it has said with ${READ_TOOL}.`)
  return waitedText(deps.db, waits, caller, target, message ? message - 1 : waits.afterSeqFor(target), arrived, signal)
}

/** How long a wait from run `caller` lasts at most: the longest call its CLI allows (waitBudgetMs). */
const budgetOf = (caller: Run): number => waitBudgetMs(isCliProvider(caller.provider) ? caller.provider : 'gemini')

/** How a waited-on side session's turn ended, as the agent reads it: what happened, then its reply whole. */
export function outcomeText(end: WaitEnd, child: Run): string {
  const name = `"${runDisplayTitle(child)}"`
  const link = runLink(child)
  switch (end.kind) {
    case 'superseded':
      return 'That session moved on to another message. Open it in Orbit to see the handoff.'
    case 'gone':
      return `Orbit no longer has a record of ${name}.`
    case 'lost':
      return `${name} stopped mid-turn: the process it ran in outside Orbit ended before it finished. Read what it said with ${READ_TOOL}.`
    case 'not-sent':
      return `${name} did not get its last message: it was not sent (refused, or dropped by a Stop), so no turn answers it. Send it again with ${SEND_TOOL}, or read what it has said with ${READ_TOOL}.`
    case 'reply-queued':
      return `The user queued a reply in this session. End your turn now so Orbit can deliver it. Do not wait again this turn. ${name} is still working${link ? ` (${link})` : ''}.`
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
      if (end.reason === 'managed')
        return `${name} is waiting on the user to review a request${link ? ` (${link})` : ''}. Ask the user to review it in the composer of the requesting session or its parent, or to reply yes or no in the requesting session. Call ${WAIT_TOOL} after the decision.`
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

/**
 * The side sessions under run `runId` (it started them, or Chad did from its thread view), oldest first, as
 * list_side_sessions says them; first, the session that started it, when Orbit runs that one, since it may send there too.
 */
export function listSideSessions(db: DatabaseSync, runId: string, approvals?: SessionsDeps['approvals'], results?: Map<string, ScratchResult>): string {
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
      const held = run.nativeRef ? (approvals?.forSession(run.provider, run.nativeRef).length ?? 0) : 0
      const status = standing(run, openKinds(open.get(run.id) ?? [], held), now, hasManagedReview(db, run.id))
      const lines = [`${i + 1}. ${runDisplayTitle(run)} (${run.provider}, ${run.model}): ${status}`]
      if (run.nativeRef) lines.push(`   Link: ${sessionLink(run.provider, run.nativeRef)}`)
      const result = results?.get(run.id)
      const collected = result && !isActive(run.status) && result.seq === lastMessageSeq(db, run.id)
      if (collected) lines.push(result.text)
      const reply = (collected ? finalAnswerSince(db, run.id, result.seq) : replies.get(run.id))?.trim()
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
  const snapshot = await sessionCostSnapshot(db, run, readUsage)
  const { cost, sideCosts, failed } = snapshot
  const partial = [cost, ...sideCosts].some((c) => c.partial)
  const lines = costLines(cost, sideCosts)
  if (!lines.length) lines.push(`${formatUsd(0)} at API prices${partial ? ' so far' : ''}`)
  if (sideCosts.length) lines.push(`This session and its ${sideCosts.length} side session${sideCosts.length === 1 ? '' : 's'}.`)
  if (failed) lines.push('Some of its records could not be read, so this is a figure so far.')
  // A figure with no dollars in it ("Cost not known for ...") carries no "so far" of its own: said apart.
  else if (partial && !lines[0]!.includes(' so far')) lines.push('Some of its records are still being read, so this may change.')
  return lines.join('\n')
}

/** A scoped estimate's inputs. Filter side sessions again after reading, since sharing can be revoked during a read. */
export async function sessionCostSnapshot(
  db: DatabaseSync, run: Run & { nativeRef: string }, readUsage: ReadUsage,
  options?: { limit: number; include?: (ref: SessionRef) => boolean },
) {
  const own = sessionRefKey(run.provider, run.nativeRef)
  const family = !options || options.include ? sessionsUnder(db, own, options?.limit) : null
  const sides = new Map<string, Side>()
  for (const child of family?.runs ?? []) {
    const key = child.nativeRef ? sessionRefKey(child.provider, child.nativeRef) : child.id
    if (key !== own && !sides.has(key)) sides.set(key, { provider: child.provider, nativeRef: child.nativeRef, run: child })
  }
  for (const ref of family?.outside ?? []) {
    const key = sessionRefKey(ref.provider, ref.nativeRef)
    if (!sides.has(key)) sides.set(key, ref)
  }
  const eligible = (side: Side) => !options || (!!side.nativeRef && options.include?.({ provider: side.provider, nativeRef: side.nativeRef }))
  const approved = [...sides.values()].filter(eligible)
  const refs = [run, ...approved].flatMap(({ provider, nativeRef }) => nativeRef ? [{ provider, nativeRef }] : [])
  const failed = await readUsage(refs).then(() => false, () => true)
  const priced = (provider: Provider, nativeRef: string | null) => nativeRef ? costOfSession(db, provider, nativeRef) : NONE_PRICED
  const included = approved.filter(eligible)
  const sideCosts = included
    .map((s) => 'run' in s ? runCost(priced(s.provider, s.nativeRef), s.run) : rowCost(priced(s.provider, s.nativeRef), s.provider, s.nativeRef))
    .filter((c) => c !== undefined)
  const ownCost = rowCost(priced(run.provider, run.nativeRef), run.provider, run.nativeRef)!
  const partial = failed || !!family?.truncated || included.length !== sides.size
  return { cost: partial ? { ...ownCost, partial: true } : ownCost, sideCosts, failed }
}

const NONE_PRICED: ReadonlyMap<string, SessionCost> = new Map()

const NOTIFY_REFUSALS: Refusals = {
  unknown: 'Orbit has no record of this session, so it cannot notify the user for it',
  starting: 'This session is still starting, so Orbit cannot notify the user for it yet',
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

export interface OrbitUpdateTools {
  runningVersion: string
  load(): Promise<Pick<Updater, 'state' | 'stagedVersion' | 'restartRequestedVersion' | 'checkNow' | 'requestRestart'> | undefined>
}

/** All download and restart decisions live in the packaged updater and quit guard. */
export function orbitUpdateHandler(db: DatabaseSync, updates: OrbitUpdateTools): NonNullable<SessionToolHandlers['update']> {
  type Loaded = Awaited<ReturnType<OrbitUpdateTools['load']>>
  const status = (updater: Loaded) => {
    const state = updater?.state()
    return JSON.stringify({
      runningVersion: updates.runningVersion,
      supported: updater !== undefined,
      stagedVersion: updater?.stagedVersion ?? null,
      downloadingVersion: state?.downloading ?? null,
      downloadError: state?.failed ?? null,
      restartRequestedVersion: updater?.restartRequestedVersion ?? null,
    })
  }
  const requireUpdater = async () => {
    const updater = await updates.load()
    if (!updater) throw new Error('Updates are unavailable in this copy of Orbit')
    return updater
  }
  return async (runId, tool, args, signal) => {
    const run = getRun(db, runId)
    if (!run) throw new Error('Unknown session')
    if (tool === UPDATE_RESTART_TOOL) {
      if (!run.nativeRef || !isActive(run.status)) throw new Error('Request an Orbit restart during an active session turn')
      if (parentOf(db, sessionRefKey(run.provider, run.nativeRef))) throw new Error('Request an Orbit restart from the top-level session')
      const { version } = args
      if (typeof version !== 'string' || !version || Object.keys(args).length !== 1) {
        throw new Error('Pass only the exact staged version as version')
      }
      const updater = await requireUpdater()
      const accepted = await updater.requestRestart(version, signal)
      return accepted
        ? `Confirmed a restart into Orbit ${version} when idle. End your turn, then check the running version after Orbit reopens.`
        : 'The restart was canceled.'
    }
    if (Object.keys(args).length) throw new Error('This Orbit update tool takes no arguments')
    if (tool === UPDATE_STATUS_TOOL) return status(await updates.load())
    const updater = await requireUpdater()
    signal?.throwIfAborted()
    await updater.checkNow()
    return status(updater)
  }
}

/**
 * The tools for the MCP server, bound to Orbit's sessions; session_cost reads usage through `readUsage`, and notify
 * shows its notification through `show`.
 */
export function sessionToolHandlers(
  deps: SessionsDeps, readUsage: ReadUsage, waits: TurnWaits, show: ShowNotice = NO_NOTICES, reminders?: Reminders,
): SessionToolHandlers {
  const oneAtATime = serialByKey<string>()
  // Reserve while awaiting review. The database claim covers retries after the call ends.
  const startingParents = new Set<string>()
  // Remember the latest failure for a caller and launch target. A later successful start clears it.
  const launchFailures = new Map<string, string>()
  return {
    async start(runId, args, signal, kind) {
      if (kind !== 'parent') return startSideSession(deps, waits, oneAtATime, launchFailures, runId, args, signal)
      const caller = callingRun(deps.db, runId)
      const words = userWords(deps.db, caller, false)
      if (!words) throw new Error('A new parent session requires a direct request this turn in the Orbit composer.')
      const key = runId + ':' + words.seq
      if (startingParents.has(key)) throw new Error('A parent session start is already pending for this session.')
      startingParents.add(key)
      try {
        return await startParentSession(deps, caller, words, args, signal)
      } finally {
        startingParents.delete(key)
      }
    },
    send: (runId, args, signal) => sendToSession(deps, waits, oneAtATime, runId, args, signal),
    wait: (runId, args, signal) => waitForSession(deps, waits, runId, args, signal),
    // Only a session Orbit runs reads others: a call from a run Orbit has no record of is refused, as every tool's is.
    // Every provider's call comes here, whatever its permission mode allowed (Antigravity's Auto allows Orbit's tools
    // unasked), so the scope holds for all of them.
    read: async (runId, args) => {
      const run = getRun(deps.db, runId)
      if (!run) throw new Error('Orbit has no record of this session, so it cannot read sessions for it')
      return readSessionText(deps, readScope(deps.db, deps.home, run), args)
    },
    list: async (runId) => {
      const caller = callingRun(deps.db, runId)
      const results = new Map<string, ScratchResult>()
      for (const child of listChildRuns(deps.db, sessionRefKey(caller.provider, caller.nativeRef))) {
        const result = await scratchResult(deps.db, caller, child)
        if (result) results.set(child.id, result)
      }
      return listSideSessions(deps.db, runId, deps.approvals, results)
    },
    cost: (runId) => sessionCostText(deps.db, runId, readUsage),
    reminder: reminders && (async (runId, args) => reminders.call(callingRun(deps.db, runId, NOTIFY_REFUSALS), args)),
    notify: (runId, args) => notifyFromSession(deps.db, runId, args, show),
  }
}
