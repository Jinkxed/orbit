import { setSetting } from './store/settings'
import { delegationRunKey, isDelegationStrategy } from '../shared/delegation'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { checkMessageFiles, parseFileLines, fileNames, mentioned, withCommand, type UserMessage } from '../shared/attachments'
import { todayLocal } from '../shared/dates'
import { errorMessage } from '../shared/errors'
import type { Subagent, SubagentPage } from '../shared/subagents'
import { warnOnce } from './skills/common'
import { folderList, FOLDERS_NOT_LOCAL } from '../shared/extraFolders'
import { TERMINAL_HOLDS } from '../shared/terminal'
import { guardedPath } from '../shared/folderAccess'
import { runLink } from '../shared/orbitLinks'
import { PLUGIN_CONTEXT, sessionContextOf, withoutDelegation } from '../shared/orbitContext'
import { assertEffort, DEFAULT_MODEL, findModel, modelRoute } from '../shared/models'
import { continueBlock, isObserved, OUTSIDE_QUIET_MS, OUTSIDE_PLACE, RECENT_MS, outsideLine, startedIn as defaultStartedIn } from '../shared/outside'
import { runDisplayTitle, runHeader, runTurnLive, STOPPING, WAITING_FOR_YOU, WORKING } from '../shared/runs'
import { recordedMessageText } from '../shared/search'
import { rememberThreadPrefix } from '../shared/threadChanges'
import { joinParagraphs } from '../shared/text'
import { withShellContext, type ShellRun } from '../shared/shell'
import { isActive, isTerminal, liveBackgroundJobs, openKinds, runWaitingReason, turnLive } from '../shared/status'
import { SCRATCH, sessionKey } from '../shared/thread'
import type { CommandTarget } from '../shared/commands'
import { PROVIDER_TRAITS } from '../shared/providerTraits'
import { FORK_INTO_DOT, FORK_MID_TURN, FORK_UNREADABLE, holdReply, PARENT_NOT_STARTED, withFiles, withNotices } from '../shared/thread'
import type { ChildDefaults, HeldReply, NewSession, Reply, ReplyMode, SessionRef, SessionTasks, SessionThread, Thread, ThreadItem, UndeliveredMessage, WaitingMessage } from '../shared/thread'
import { isPermissionProfile, isProvider } from '../shared/types'
import type { BackgroundJob, ChangeEvent, Provider, Run, SessionStartResult, StartedIn } from '../shared/types'
import type { OutsideApproval } from '../shared/outsideApproval'
import { acceptMessage, discardAttachments, isRecorded, markRecorded, savedBytes, savedIds, sendOrDiscard } from './attachments'
import { type Access, mayTouch } from './backgroundAccess'
import { inboxText, sameReply } from './outside/deliver'
import { checkGuardedRoot, type FolderChecks } from './folderGrant'
import { forYouHome, scratchRoot } from './paths'
import { hasManagedReview } from './managedRequests'
import { serialByKey } from './serial'
import { withDeadline } from './timeout'
import { costField, fileOutsideSession, gitField, openWays, runOpenWays, runStep, sessionRefKey, ticketsField } from './outside/file'
import { folderFields, workFolderField } from './outside/worktree'
import type { SessionSource } from './outside/sources/types'
import type { ContextualReplies } from './housekeeping/contextualReplies'
import { readThreadRecord, threadRecordRevision, type ThreadRecord } from './outside/thread/tail'
import { WriterHeldError, type DeliveryGuard } from './providers/types'
import { DOT_CONNECTION_CHANGED, DOT_NOT_CONNECTED, sameDotDestination } from './providers/dot/adapter'
import { noteAttachmentRefs } from './store/attachmentRefs'
import { iso, stmt } from './store/db'
import { externalSessionOfRun, getExternalSession, outsideWaitsOnChad, setClaudeRunning } from './store/external'
import type { ExternalSession } from './store/external'
import { appendEvent, dotRunOf, getRun, hasNewerTurnActivity, listOpenPendingForRun, openDeliveryMessage, recentUserMessages, runInstruction, runNotices, runTurnStep, setRunExtraFolders, type SentMessage } from './store/runs'
import { usableExtraFolders, validateExtraFolders } from './extraFolders'
import { gitProgressOf } from './store/gitProgress'
import { runCardKey, setPinned } from './store/board'
import { observeAppTitle } from './store/sessionTitles'
import { workFolderOf } from './store/workFolders'
import { ticketsForSession } from './store/tickets'
import { costOfSession, rowCost, runCost } from './store/costs'
import type { ShellRuns } from './shell'
import type { ResolvedTarget } from './skills/catalog'
import { assertFolder, GeminiReplySavedError, isFolder, QUITTING, type RunSupervisor } from './supervisor'
import { CODEX_MOVED, CODEX_WAITING, UnconfirmedTerminalSend, type SharedCodex } from './providers/codex/sharedTerminal'
import { cannotGo, Outbox, shownReply, type OutboxEntry } from './outbox'

/** What the board's sessions need from the rest of main; tests pass fakes. */
export interface SessionsDeps {
  db: DatabaseSync
  supervisor: Pick<RunSupervisor, 'startRun' | 'continueRun' | 'readHistory'> &
    Partial<Pick<RunSupervisor, 'checkMessage' | 'checkSideCapabilities' | 'checkSideLaunch' | 'terminalHolds' | 'appHolds' | 'boardHolders' | 'earlyReply' | 'extraFoldersChanged' | 'folderChangeBusy' | 'dotDestination'>>
  sources: SessionSource[]
  contextualReplies?: ContextualReplies
  /** The home folder, for folders shown from ~. */
  home: string
  now?: () => number
  log?: (message: string) => void
  /** Replies held until their session's turn ends; without it, a reply mid-turn is refused. */
  held?: HeldReplies
  /** Live Claude sessions (desktop or terminal); without it, liveness is unknown and no Claude outside session is written. */
  live?: LiveSessions
  codexTerminal?: SharedCodex
  codexResume?: (threadId: string) => Promise<string | null>
  /**
   * Queues a reply on a Codex thread another process (the Codex app) holds, and wakes that app to run it
   * (thread/queue/add, then codex://threads/wake). Without it, such a reply is refused with CODEX_WRITER_HELD.
   */
  codexQueue?: (threadId: string, message: UserMessage) => Promise<void>
  /** Replies sent into live sessions that their record has not shown yet; without it, nothing notes them. */
  deliveries?: LiveDeliveries
  /** Tool approvals sessions Orbit does not drive wait on, answered from the thread view; without it, none show. */
  approvals?: { forSession(provider: Provider, sessionId: string): OutsideApproval[] }
  /** Shell commands Chad ran from a thread view (`!cmd`), shown in it until his next message carries them. */
  shells?: Pick<ShellRuns, 'list' | 'restore'>
  /**
   * Whether macOS keeps Orbit itself out of a guarded folder root (macOSBlocks): a folder a run's tools were refused is
   * named in its thread view only when it does.
   */
  folderChecks: FolderChecks
  /** Records a guarded folder root a thread Chad opened got into (FolderGrants.grant); without it, none is. */
  grantFolder?: (root: string) => void
  /** The thread view showing session `key` should read it again (a folder check answered after the load did). */
  threadChanged?: (key: string, filed?: { movedTo: SessionRef; replyError: string }) => void
  /** What waits for a run Orbit drives behind a slash command (RunSupervisor.heldFor); without it, none shows. */
  waitingFor?: (runId: string) => HeldReply[]
  /** Whether a provider can take a held reply now (not hidden, not missing); without it, every one can. */
  providerShown?: (provider: Provider) => boolean
  routerAvailable?: () => boolean
  /** The ChatGPT dot while it is ready: its room and name. Without it, or null, a session with the dot is refused. */
  dot?: () => { roomId: string; name: string } | null
  /** The board's layout changed (the dot's new run pinned): the windows read it again. */
  boardChanged?: () => void
}

/** What replying needs to know about live Claude sessions, and how a reply reaches one. */
export interface LiveSessions {
  /** Last registry reading, for display only. Opening the terminal checks again. */
  backgroundJob?(nativeRef: string): string | undefined
  /**
   * Fresh: null when Orbit cannot read whether a live process holds the session; false when none does; else the way
   * into the process that does, from the same reading (resolving once its record shows the turn).
   */
  holderNow(nativeRef: string, desktopSessionId: string | null): Promise<{ jobId?: string | undefined; deliver(message: UserMessage): Promise<{ seen: Promise<boolean> }> } | false | null>
}

/** What a reply says when the Codex app holds the thread: its app-server refuses a second writer. */
export const CODEX_WRITER_HELD = 'Open in the Codex app to reply: it has this thread open'
/** What a slash command says when the Codex app holds the thread: queued there, it would reach the model as text. */
export const CODEX_COMMAND_HELD = "Slash commands can't run in a thread the Codex app holds. Open it in the Codex app."
/** What a slash command says when a live process outside Orbit holds the Claude session: its inbox takes text only. */
export const commandHeldThere = (where: StartedIn): string =>
  `Slash commands can't run in a session open in ${OUTSIDE_PLACE[where]}. Run it there.`

/** Where to reply when a reply into a live Claude session did not land, by where the session runs. */
export const openThere = (where: StartedIn): string =>
  where === 'terminal' ? 'Reply in its terminal: this session is open there' : `Open in ${OUTSIDE_PLACE[where]} to reply: this session is open there`

/** What a reply to a Claude session says when Orbit cannot read whether a live process holds it. */
export const LIVENESS_UNKNOWN = 'Orbit cannot tell whether this Claude session is open elsewhere, so it sends nothing'

/** What the composer notes while a live process holds a Claude session: the reply goes into it, from Orbit. */
export const liveNote = (where: StartedIn): string =>
  where === 'terminal'
    ? 'Claude sees these replies as messages from another session. Give approvals in the terminal.'
    : `Sends into the session open in ${OUTSIDE_PLACE[where]}, as a message from Orbit`

const SHARED_PROMPT = 'Use the shared Claude terminal to reply directly.'

/** A live terminal needs a different command from an idle session. Resuming alongside a foreground CLI risks two writers. */
function threadReply(deps: SessionsDeps, session: ExternalSession | null, resumeCommand: string | null, reply: ReplyMode, key: string, thread: Thread | null): Pick<SessionThread, 'resumeCommand' | 'reply' | 'claudeTerminal'> {
  const result = { resumeCommand, reply: deps.deliveries?.withNote(key, reply, thread) ?? reply }
  if (!session || !heldLive(session)) return result
  const job = deps.live?.backgroundJob?.(session.nativeRef)
  if (job) return { claudeTerminal: 'shared', resumeCommand: `claude attach ${job}`, reply: { mode: 'blocked', message: SHARED_PROMPT } }
  if (whereStarted(session) !== 'terminal') return result
  return { ...result, claudeTerminal: 'relay', resumeCommand: resumeCommand && `${resumeCommand} --bg` }
}

/** The thread view's note while a reply sent into a live session has not shown in its record yet. */
export const SENT_WAITING = 'Sent into the session; waiting for it to pick it up'
/** The note once it has not shown within the wait: sent all the same, so nothing is to be sent again. */
export const SENT_UNSEEN = 'Sent into the session, but it has not shown up there yet; check it there before sending again'

/** How many texts posted into one live session are kept, and for how many sessions (LiveDeliveries.sentTo). */
const SENT_TEXTS_MAX = 20
const SENT_SESSIONS_MAX = 200
/** How long after Orbit sends a message the CLI's queue line for it may be written (it is written at once). */
export const QUEUED_AFTER_SEND_MS = 60_000
/** How far the CLI's clock may read before Orbit's for the same moment. */
const CLOCK_SLACK_MS = 5_000

/**
 * The words a waiting message shows when it is Orbit's send `s` (queued just after it was sent, not an older one's twin),
 * else null. An inbox post is recorded as posted (inboxText), so it matches as is and shows without the fileLine block
 * ending it. A message to Orbit's own run is recorded as typed, or, when it carried files by path, with their block after
 * the words (the Claude adapter's wireMessage): only then does the block come off, so a typed line that merely looks like
 * one stays.
 */
function sentWords(w: WaitingMessage, s: SentMessage): string | null {
  if (w.at === null) return null
  const at = Date.parse(w.at)
  if (at < s.at - CLOCK_SLACK_MS || at > s.at + QUEUED_AFTER_SEND_MS) return null
  if (s.inbox) return sameReply(w.text, s.text) ? parseFileLines(w.text, 'end').text : null
  if (sameReply(w.text, s.text)) return w.text
  const words = parseFileLines(w.text, 'end').text
  if (words !== w.text && sameReply(words, s.text)) return words
  // Claude records provider-only suffixes in the queue, after the typed text and before attached paths.
  const typed = withoutDelegation(words)
  return typed !== words && sameReply(typed, s.text) ? typed : null
}

/**
 * Replies sent into live sessions, by the session key the thread view shows, until each session's record shows them:
 * the view notes they are waiting, and warns (without a resend) when one did not show within the wait. A later reply
 * that shows clears the warning. Held in memory.
 */
export class LiveDeliveries {
  private readonly pending = new Map<string, { waiting: number; postedAt: number }>()
  /** What was posted into each session and when, newest last, so its queue can show it (queuedOf); bounded, oldest dropped. */
  private readonly sent = new Map<string, SentMessage[]>()

  constructor(private readonly broadcast: (event: ChangeEvent) => void) {}

  /** Notes a reply posted to the session `key` (the inbox got its inboxText), which shows until `seen` settles. */
  track(key: string, seen: Promise<boolean>, message: UserMessage): void {
    const posted: SentMessage = { text: inboxText(message), at: Date.now(), inbox: true, ...withFiles(fileNames(message.images)) }
    const sent = [...(this.sent.get(key) ?? []), posted].slice(-SENT_TEXTS_MAX)
    this.sent.delete(key)
    this.sent.set(key, sent)
    if (this.sent.size > SENT_SESSIONS_MAX) this.sent.delete(this.sent.keys().next().value!)
    const entry = this.pending.get(key) ?? { waiting: 0, postedAt: 0 }
    entry.waiting++
    entry.postedAt = posted.at
    this.pending.set(key, entry)
    void seen.then((shown) => {
      entry.waiting--
      if (entry.waiting === 0 && shown && this.pending.get(key) === entry) this.pending.delete(key)
      this.broadcast({ kind: 'thread', key })
    })
  }

  /** What was posted into the session `key`, oldest first. */
  sentTo(key: string): SentMessage[] {
    return this.sent.get(key) ?? []
  }

  /** A timeout warning can outlive the turn. Never suppress a newer answer's suggestion. */
  withNote(key: string, reply: ReplyMode, thread: Thread | null): ReplyMode {
    const entry = this.pending.get(key)
    if (!entry || reply.mode !== 'continue') return reply
    const message = entry.waiting > 0 ? SENT_WAITING : SENT_UNSEEN
    const answer = thread?.items.findLast((item) => item.kind === 'assistant')
    if (answer?.at && Date.parse(answer.at) > entry.postedAt) return { ...reply, message }
    return { ...reply, message, unconfirmedLiveReply: true }
  }
}

/**
 * The thread without its queue, and the waiting messages that are Orbit's to show: those Orbit sent into this session
 * (`sent`, matched by words and time: sentWords), and only while something can take them (`live`: Orbit's turn, or a
 * turn running in the live process holding it). A queue line names no sender, so a message queued by anything else (another session's,
 * even with the text of one of Chad's earlier ones) never shows as Chad's.
 */
function queuedOf(thread: Thread | null, live: boolean, sent: () => SentMessage[]): { thread: Thread | null; queued: WaitingMessage[] } {
  if (!thread?.waiting) return { thread, queued: [] }
  const { waiting, ...rest } = thread
  if (!live) return { thread: rest, queued: [] }
  // Oldest first, as the queue holds them, so each waiting message (in queue order) is matched to its own send, by text
  // and time. One that carried files shows them as files, and its words without their lines (sentWords).
  const mine = [...sent()].sort((a, b) => a.at - b.at)
  const used = new Set<SentMessage>()
  const queued = waiting.flatMap((w) => {
    for (const s of mine) {
      const words = used.has(s) ? null : sentWords(w, s)
      if (words === null) continue
      used.add(s)
      return [{ ...w, text: words, ...withFiles(s.files ?? []) }]
    }
    return []
  })
  return { thread: rest, queued }
}

/** How many recent folders the composer's folder picker offers. */
export { recentFolders, RECENT_FOLDERS } from './recentFolders'

/** A session ref from the renderer, shape only: `{ type: 'outside' | 'run', id }` with a non-empty id. */
export function parseSessionRef(v: unknown): SessionRef {
  const r = v as { type?: unknown; id?: unknown } | null
  if (!r || (r.type !== 'outside' && r.type !== 'run') || typeof r.id !== 'string' || !r.id) throw new Error('Invalid session')
  return { type: r.type, id: r.id }
}

/** The `/` menu command a send names (a row completed it): a non-empty string, or absent. Throws on anything else. */
export function pickedCommand(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !v) throw new Error('Invalid command')
  return v
}

/**
 * A new session from the composer, its settings checked before anything is written: a known provider, a model of that
 * provider, null or an effort the model takes (assertEffort), a fast boolean, a folder string (the supervisor checks it
 * is an absolute folder that exists), a known permission profile, a well-formed command (pickedCommand), a list of
 * extra folder strings (validateExtraFolders checks them when the run starts) and parent. Its message (`text` and
 * `images`) is passed on as given, checked when it is accepted (acceptMessage).
 */
export function parseNewSession(v: unknown): Omit<NewSession, 'text' | 'images'> & { text: unknown; images: unknown } {
  const s = (v ?? {}) as Record<string, unknown>
  const provider = s['provider']
  if (!isProvider(provider)) throw new Error('Invalid provider')
  const model = findModel(s['model'] as string | undefined, provider)
  if (!model) throw new Error(`Unknown ${String(provider)} model ${String(s['model'])}`)
  const effort = s['effort'] ?? null
  if (effort !== null && typeof effort !== 'string') throw new Error('Invalid effort')
  assertEffort(model.id, effort, provider)
  const fast = s['fast']
  if (typeof fast !== 'boolean') throw new Error('Invalid fast mode')
  const folder = s['folder']
  if (typeof folder !== 'string' || (folder !== SCRATCH && !isAbsolute(folder))) throw new Error('The folder must be an absolute path')
  const permissionProfile = s['permissionProfile']
  if (!isPermissionProfile(permissionProfile)) throw new Error('Invalid permission profile')
  const out: ReturnType<typeof parseNewSession> = { provider, model: model.id, effort, fast, folder, permissionProfile, text: s['text'], images: s['images'] }
  if (s.delegation !== undefined) {
    if (!isDelegationStrategy(s.delegation)) throw new Error('Invalid delegation strategy')
    out.delegation = s.delegation
  }
  if (s.agentInterview === true) out.agentInterview = true
  const command = pickedCommand(s['command'])
  if (command) out.command = command
  if (s['extraFolders'] !== undefined) out.extraFolders = folderList(s['extraFolders'])
  if (s['parent'] !== undefined) {
    const p = (s['parent'] ?? {}) as { ref?: unknown; fork?: unknown }
    if (typeof p.fork !== 'boolean') throw new Error('Invalid parent session')
    out.parent = { ref: parseSessionRef(p.ref), fork: p.fork }
  }
  return out
}

export const CONNECTOR_USE_GUIDANCE = 'For connector-dependent work, verify the required operation, account and scope with your own provider before use. ' +
  'An unverified Orbit hint alone is inconclusive. Check your listed tools, tool search and permitted read-only account checks first. Never retry a refused operation. ' +
  'If access is missing, unverified or refused, leave that part of the task undone and report the blocker.'

/**
 * Starts a run from the board's composer, or from a thread view under that card's top session (`parent`):
 * the run is written with the parent's provider session (parent_ref), so the board folds it under that card while the
 * card is there. A parent still starting has no provider session to link to, so nothing starts under it yet. Fresh,
 * the run gets only the prompt; forked, see forkStart. Everything that can refuse does so before anything is written;
 * the message is accepted (its images saved) after the settings and the parent pass, and a start refused after that
 * removes them. `typed` marks the command Chad's message calls (as the composer's menu lists them for the provider and
 * folder); without it, the message is text.
 */
export async function startSession(
  deps: SessionsDeps,
  input: unknown,
  typed: TypedMessage = async (_target, message) => message,
  /** Told the run's row exists (written, its CLI not yet started); nothing is when the start refuses before that. */
  onCreated?: (run: Run) => void,
  workerSignal?: AbortSignal,
  beforeFirstWrite?: DeliveryGuard,
  pluginContext?: string,
  /** Validated requirements supplied by the side-session tool, outside the composer input. */
  connectorRequirements?: readonly string[],
): Promise<SessionStartResult> {
  const s = parseNewSession(input)
  if (s.agentInterview && (s.parent || s.command || s.provider === 'copilot' || PROVIDER_TRAITS[s.provider].oneConversation))
    throw new Error('Start an agent interview in a new session without a command.')
  if (PROVIDER_TRAITS[s.provider].oneConversation) return startDotSession(deps, s)
  const parent = s.parent ? parentFacts(deps, resolveSession(deps.db, s.parent.ref)) : null
  if (parent && !parent.nativeRef) throw new Error(PARENT_NOT_STARTED)
  const fork = parent && s.parent?.fork ? await forkStart(deps, parent, s.provider, s.model) : null
  const message = await acceptMessage(s.text, s.images)
  return sendOrDiscard(message, async () => {
    // A first message prepared around Chad's words (a fork's context) is Orbit's, never a command, but the `/name` words
    // in his words are his (read now, before the context joins them). A Scratch session's commands are any scratch
    // folder's, so they are checked before its folder is made.
    const first = s.agentInterview || fork?.kind === 'context'
      ? mentioned(message)
      : await typed({ provider: s.provider, folder: s.folder }, message, s.command)
    const scratch = s.folder === SCRATCH ? newScratchFolder() : null
    let created = false
    try {
      return await deps.supervisor.startRun(s.provider, first, {
        model: s.model,
        effort: s.effort,
        fast: s.fast,
        folder: scratch ?? s.folder,
        permissionProfile: s.permissionProfile,
        extraFolders: s.extraFolders,
        ...(parent?.nativeRef ? { parentRef: sessionRefKey(parent.provider, parent.nativeRef) } : {}),
        ...(fork?.kind === 'native' ? { forkFrom: fork.from } : {}),
        ...(pluginContext && { firstMessage: joinParagraphs(message.text,
          PLUGIN_CONTEXT + pluginContext) }),
        ...(s.agentInterview && { firstMessage: joinParagraphs(message.text, INTERVIEW) }),
        ...(fork?.kind === 'context' ? { firstMessage: joinParagraphs(message.text, fork.context) } : {}),
        ...(connectorRequirements?.length ? { firstMessage: joinParagraphs(message.text,
          `Required connector operations for this task: ${connectorRequirements.join(', ')}. ` +
          'This handoff grants no access or approval. ' + CONNECTOR_USE_GUIDANCE) } : {}),
        workerSignal,
        ...(beforeFirstWrite && { beforeFirstWrite }),
        onCreated: (run) => {
          if (s.delegation && !parent) setSetting(deps.db, delegationRunKey(run.id), s.delegation)
          onCreated?.(run)
          created = true
        },
      })
    } catch (err) {
      // A Scratch start refused before its run was written leaves no folder behind.
      if (scratch && !created) rmSync(scratch, { recursive: true, force: true })
      throw err
    }
  }, isRecorded)
}

// The provider transcripts hide Orbit context. Keep the opening stable for sessions already in the local log.
const INTERVIEW_OPENER = '<orbit_context>\nOrbit agent interview. '
const INTERVIEW = [
  INTERVIEW_OPENER + 'The message and attachments describe the agent to design. Do not perform that work.',
  'Interview me one question at a time. Ask about one missing decision per turn, in plain chat. Skip anything I already answered.',
  'Clarify what should trigger the agent, what it may read, how to decide, who gets the result and what needs approval. Do not assume a schedule, provider or access.',
  'If orbit_capabilities is listed, use it only for guidance relevant to the design. Look up {"id":"managed-history"} for continuity between checks and {"id":"managed-schedule"} for timing and run settings. A lookup grants no access or approval.',
  'If I am exploring options, show a concise draft and ask before saving. For a clear request to create a new agent or migrate an external one, save once with draft_agent without asking again. Saving the draft grants no approval to run it. Leave the external job and its schedule alone.',
  'Use list_managed_agents and read_managed_agent to find the current draft or existing agent by its saved ID. Use projectFolder for the intended project.',
  'If setup is requested and request_managed_agent_action is listed, propose the model, working folder and timing in the composer for explicit approval. Propose configuration with enable: false. If the tool is unavailable, describe the proposed settings in chat. Never enable the schedule or run the job during the interview.',
  'A first check or a fresh session after a detach or a model or folder change may have no earlier result. Plan to use native managed history and report gaps.',
  'Reserve draft_pr_reviewer for standalone private read-only reviews of newly opened GitHub pull requests. Use draft_agent for new scheduled reviewers. Use only the relevant capability, draft and managed agent tools described above.',
  'Omit credentials, private examples, identifiers and chat history. If the save tool is unavailable, give me the draft here.',
  '</orbit_context>',
].join('\n')

/** What a session with the dot under another session says: the dot keeps its one conversation. */
export const DOT_NO_PARENT = "Your dot keeps one conversation of its own; it can't start under another session"

/** The dot's starts, one at a time per database, so two at once never make two runs. */
const oneDotStartAtATime = serialByKey<DatabaseSync>()

/**
 * A new session with the dot: its one conversation, so never a second run. A message goes into the dot's run on its
 * room when there is one (continued, as a reply is); else it starts that run (with no folder: the dot runs nowhere on
 * this Mac), named after the dot and pinned. Either way it answers the dot's run. Refused while the dot is not ready,
 * and under a parent.
 */
async function startDotSession(deps: SessionsDeps, s: ReturnType<typeof parseNewSession>): Promise<SessionStartResult> {
  if (s.parent) throw new Error(DOT_NO_PARENT)
  const dot = deps.dot?.() ?? null
  if (!dot) throw new Error(DOT_NOT_CONNECTED)
  const destination = deps.supervisor.dotDestination?.()
  if (!destination || destination.roomId !== dot.roomId) throw new Error(DOT_CONNECTION_CHANGED)
  const name = dot.name
  const message = await acceptMessage(s.text, s.images)
  const go = async (): Promise<SessionStartResult> => {
    if (!sameDotDestination(deps.supervisor.dotDestination?.() ?? null, destination)) throw new Error(DOT_CONNECTION_CHANGED)
    const existing = dotRunOf(deps.db, destination.roomId)
    if (existing) {
      await deps.supervisor.continueRun(existing.id, { ...message, dotDestination: destination })
      return { ...(getRun(deps.db, existing.id) ?? existing), continued: true }
    }
    const run = await deps.supervisor.startRun(s.provider, message, { model: s.model, permissionProfile: s.permissionProfile, dotDestination: destination })
    // Only a run that reached the room is the dot's: one whose start failed shows its failure, and the next message
    // starts the dot's run again. Named here as it is made; the dot's wiring names a run it finds at connect (adopt).
    if (run.nativeRef === destination.roomId && sameDotDestination(deps.supervisor.dotDestination?.() ?? null, destination)) {
      observeAppTitle(deps.db, s.provider, destination.roomId, name, true)
      const key = runCardKey(deps.db, run.id)
      if (key) {
        setPinned(deps.db, key, true)
        deps.boardChanged?.()
      }
    }
    return getRun(deps.db, run.id) ?? run
  }
  // Continuing the dot's run records the message first: a send refused after that keeps its files (isRecorded).
  return oneDotStartAtATime(deps.db, () => sendOrDiscard(message, go, isRecorded))
}

/**
 * Makes a Scratch session's own folder under `root`: scratch-<local date>-<six hex digits>, as Claude desktop names its
 * scratch folders, so both show as Scratch (isScratchName).
 */
export function newScratchFolder(root = scratchRoot(), now = new Date()): string {
  const folder = join(root, `scratch-${todayLocal(now.getTime())}-${randomBytes(3).toString('hex')}`)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  // Never reuse another session’s directory, even on a random-name collision.
  mkdirSync(folder, { mode: 0o700 })
  return folder
}

/**
 * Chad's typed message marked with the slash command it calls, against the `/` menu's list for `target`. `picked` is
 * the command a menu row completed: refused (thrown) when the message no longer calls it.
 */
export type TypedMessage = (target: CommandTarget, message: UserMessage, picked?: string) => Promise<UserMessage>

/** A board session as a parent: its provider session, folder and title, and whether a turn is running in it now. */
interface ParentFacts {
  provider: Provider
  nativeRef: string | null
  /** Absolute; null when it names none. */
  folder: string | null
  /** Absolute; empty when it has none (an outside session never does). */
  extraFolders: string[]
  title: string
  live: boolean
  /** The model Orbit runs it on; null when Orbit does not know it (an outside session). */
  model: string | null
  /** Orbit runs it in fast mode (never for an outside session, whose speed Orbit does not know). */
  fast: boolean
  /** The effort Orbit runs it at; null when it names none (an outside session's is its own app's). */
  effort: string | null
}

function parentFacts(deps: SessionsDeps, parent: ResolvedSession): ParentFacts {
  if ('run' in parent) {
    const r = parent.run
    return {
      provider: r.provider,
      nativeRef: r.nativeRef,
      folder: r.folder || null,
      extraFolders: r.extraFolders,
      title: runTitle(deps.db, r),
      live: runTurnLive(r, (deps.now ?? Date.now)()),
      model: r.model,
      fast: r.fast,
      effort: r.effort,
    }
  }
  const o = parent.outside
  return {
    provider: o.provider,
    nativeRef: o.nativeRef,
    folder: o.folder,
    extraFolders: [],
    title: outsideTitle(o),
    live: outsideTurnLive(o, (deps.now ?? Date.now)()),
    model: null,
    fast: false,
    effort: null,
  }
}

/**
 * Whether a `provider` session on `model` forks the parent natively: on its provider and route (forkStart). With no
 * model, the parent's own route is assumed (childDefaults, asked before a model is picked).
 */
const forksNatively = (p: ParentFacts, provider: Provider, model?: string): boolean =>
  p.provider === provider && (model === undefined || modelRoute(p.model, p.provider) === modelRoute(model, provider))

/**
 * Why a new `provider` session may not fork from the parent now, without reading anything: a native fork not mid-turn
 * (it would copy a half-written turn), where one carrying the parent's context reads its record as of its last
 * finished turn; a parent still starting has nothing to fork. Nothing forks into the dot (its one conversation).
 */
function forkBlockedNow(p: ParentFacts, provider: Provider, model?: string): string | null {
  if (provider === 'copilot' || p.provider === 'copilot') return 'Copilot CLI does not support forks in Orbit'
  if (PROVIDER_TRAITS[provider].oneConversation) return FORK_INTO_DOT
  if (!p.nativeRef) return PARENT_NOT_STARTED
  return p.live && forksNatively(p, provider, model) ? FORK_MID_TURN : null
}

/**
 * Why a new `provider` session may not fork from the parent, or null when it may: forkBlockedNow, and across providers
 * the parent's record must read (its context is built from it). `readable` reads it, once for every provider asking.
 */
async function forkBlockedReason(p: ParentFacts, provider: Provider, readable: () => Promise<boolean>): Promise<string | null> {
  const now = forkBlockedNow(p, provider)
  if (now || p.provider === provider) return now
  return (await readable()) ? null : FORK_UNREADABLE
}

/** How a forked child starts: the provider's native fork of the parent, or fresh with the parent's context after the prompt. */
type ForkStart = { kind: 'native'; from: { provider: Provider; nativeRef: string } } | { kind: 'context'; context: string }

/**
 * A forked child's start. On the parent's own provider and route it is that provider's native fork (Claude's
 * --fork-session, Codex's thread/fork, agy's ACP session/fork), which never writes the parent's record. Across
 * providers, or between OpenRouter and the provider's own models (Codex cannot move a thread between model
 * providers), it starts fresh with the parent's title, folder, first message and last answer from its record as the
 * thread view reads it. Rejects with why when it cannot fork.
 */
async function forkStart(deps: SessionsDeps, p: ParentFacts, provider: Provider, model: string): Promise<ForkStart> {
  const blocked = forkBlockedNow(p, provider, model)
  if (blocked) throw new Error(blocked)
  const nativeRef = p.nativeRef!
  if (forksNatively(p, provider, model)) return { kind: 'native', from: { provider, nativeRef } }
  const thread = await threadOf(deps, p.provider, nativeRef)
  if (!thread) throw new Error(FORK_UNREADABLE)
  return { kind: 'context', context: sessionContextOf({ title: p.title, folder: p.folder, thread }) }
}

/**
 * What a new session under a card starts with: its top session's provider, model, speed, effort and absolute folder, and whether a
 * new session on each provider may fork from it (null) or why not. Rejects an unknown session.
 */
export async function childDefaults(deps: SessionsDeps, ref: SessionRef): Promise<ChildDefaults> {
  const p = parentFacts(deps, resolveSession(deps.db, ref))
  const known = findModel(p.model ?? undefined, p.provider)?.id ?? null
  let read: Promise<boolean> | null = null
  const readable = () => (read ??= threadOf(deps, p.provider, p.nativeRef!).then(Boolean))
  const [model, claude, codex, gemini, copilot, dot] = await Promise.all([
    known ?? (p.nativeRef ? recordedModel(deps, p.provider, p.nativeRef) : DEFAULT_MODEL[p.provider].model),
    forkBlockedReason(p, 'claude', readable),
    forkBlockedReason(p, 'codex', readable),
    forkBlockedReason(p, 'gemini', readable),
    forkBlockedReason(p, 'copilot', readable),
    forkBlockedReason(p, 'dot', readable),
  ])
  return {
    parent: ref, provider: p.provider, model, fast: p.fast, effort: p.effort, folder: p.folder, extraFolders: p.extraFolders,
    forkBlocked: { claude, codex, gemini, copilot, dot },
    live: p.live,
  }
}

/** Why a session in Orbit's terminal keeps its folders: its TUI keeps the ones it was launched with until it closes. */
export const FOLDERS_IN_TERMINAL = "This session is open in Orbit's terminal: close the terminal to change its folders"
/** Why a Codex thread the Codex app holds keeps its folders: the app runs its turns, with its own. */
export const FOLDERS_IN_CODEX_APP = 'The Codex app has this thread open: close it there to change its folders'
/** Why a session whose replies wait for the outside process it was filed from keeps its folders: those go there first. */
const FOLDERS_REPLIES_WAITING = 'Replies to this session are still waiting to reach it: change its folders once they are sent'
/** Why a Claude session a live process outside Orbit holds keeps its folders: that process runs with its own. */
export const foldersHeldThere = (where: StartedIn): string => `This session is open in ${OUTSIDE_PLACE[where]}: quit it there to change its folders`
/** Why a session keeps its folders while a message is on its way to it: the message goes with the list it was checked with. */
export const FOLDERS_SENDING = 'This session is sending a message: change its folders once it is sent'
/** Why a session keeps its folders while Orbit takes it back after a restart: that goes with the list read as it began. */
export const FOLDERS_RECONNECTING = 'Orbit is reconnecting to this session: change its folders once it has reconnected'
/** Why the Tasks session takes no extra folders: it runs with no tools, so it reads none. */
const FOLDERS_TOOLLESS = 'The Tasks session works without folders'

/**
 * Why run `run`'s extra folders cannot change now, or null when they can: its agent runs nothing on this Mac (the
 * dot), it works in the tool-less Tasks session's folder, a message is on its way to it or Orbit is reconnecting to it
 * (folderChangeBusy: the setter reads this again after its own reads, then saves at once), or its next message goes to
 * a process Orbit did not launch
 * with the new list (Orbit's terminal holds it, a live process outside Orbit holds the Claude session it was filed
 * from, or the Codex app holds its thread), so a chip there would show a folder the agent never gets.
 */
function folderChangeRefusal(deps: SessionsDeps, run: Run): string | null {
  if (run.provider === 'copilot') return 'Copilot sessions use one folder'
  if (!PROVIDER_TRAITS[run.provider].local) return FOLDERS_NOT_LOCAL
  if (run.folder === forYouHome()) return FOLDERS_TOOLLESS
  const busy = deps.supervisor.folderChangeBusy?.(run.id)
  if (busy) return busy === 'sending' ? FOLDERS_SENDING : FOLDERS_RECONNECTING
  const held = holderElsewhere(deps, run)
  if (!held) return null
  if (held.to === 'terminal') return FOLDERS_IN_TERMINAL
  if (held.to === 'waiting') return FOLDERS_REPLIES_WAITING
  if (held.to === 'live') return foldersHeldThere(held.where)
  return FOLDERS_IN_CODEX_APP
}

/**
 * Replaces a run's extra folders: checked against its main folder (validateExtraFolders), saved, then its session told
 * (the adapter applies to a live one those that pass the check now, usableExtraFolders). Resolves to the list saved.
 * Rejects an unknown session, one that is not a run (Orbit does not drive an outside session, so it has no run to carry
 * them), one whose folders cannot change now (folderChangeRefusal), and a refused folder, saving nothing.
 */
export async function setSessionExtraFolders(deps: SessionsDeps, ref: SessionRef, folders: unknown): Promise<string[]> {
  const runOf = (): Run => {
    const resolved = resolveSession(deps.db, ref)
    if (!('run' in resolved)) throw new Error('Extra folders can only be set on a session Orbit runs')
    const refused = folderChangeRefusal(deps, resolved.run)
    if (refused) throw new Error(refused)
    return resolved.run
  }
  const run = runOf()
  // The saved ones it keeps are not read again: taking a folder out never fails on another that is gone.
  const kept = await validateExtraFolders(run.folder, folders, run.extraFoldersError ? {} : { saved: run.extraFolders })
  // A live session is handed only the kept folders that pass the check now; the send's own check names the others.
  const usable = await usableExtraFolders(run.folder, kept)
  // Read again after the checks: the terminal or an outside app may have taken the session meanwhile.
  const now = runOf()
  setRunExtraFolders(deps.db, now.id, kept)
  deps.supervisor.extraFoldersChanged?.(now, usable)
  return kept
}

/** A run's title as the board shows it: its session's own name, else the generated one, else its instruction. */
export const runTitle = (db: DatabaseSync, run: Run): string => runDisplayTitle(run, outsideLine(runInstruction(db, run.id) || run.title))

/** An outside session's title as the board shows it: its own name, else the listed title, else its first message. */
export const outsideTitle = (s: ExternalSession): string => s.sessionTitle ?? (s.title?.trim() || outsideLine(s.firstMessage))

/** An outside session's turn works now: its record shows one in progress, and it is live (turnLive). */
export function outsideTurnLive(s: ExternalSession, now: number): boolean {
  return s.lastTurn === 'in_progress' && turnLive(s.processRunning, iso(s.recordActivityAt), now)
}

const sourceOf = (sources: SessionSource[], provider: Provider): SessionSource | undefined => sources.find((s) => s.provider === provider)

/**
 * A board session as what backs it: a run (one Orbit started, or an outside session already filed, which shows as its
 * run) or an outside session Orbit only observes. Rejects an unknown session.
 */
export type ResolvedSession = { run: Run } | { outside: ExternalSession }

/** The outside session a resolved session has: its own, or the one its run was filed from (none for a run Orbit started). */
export const ownOutsideSession = (db: DatabaseSync, resolved: ResolvedSession): ExternalSession | null =>
  'run' in resolved ? externalSessionOfRun(db, resolved.run.id) : resolved.outside

export function resolveSession(db: DatabaseSync, ref: SessionRef): ResolvedSession {
  if (ref.type === 'run') {
    const run = getRun(db, ref.id)
    if (!run) throw new Error(`Unknown run ${ref.id}`)
    return { run }
  }
  const outside = getExternalSession(db, ref.id)
  if (!outside) throw new Error(`Unknown outside session ${ref.id}`)
  const filed = outside.state === 'filed' && outside.runId ? getRun(db, outside.runId) : null
  return filed ? { run: filed } : { outside }
}

/** Reads the subagents for a known session, or null if the provider read failed. */
export const sessionSubagents = (deps: SessionsDeps, ref: SessionRef): Promise<Subagent[] | null> =>
  readSubagents<Subagent[]>(deps, ref, [], 'subagents', (source, nativeRef) => source.subagents?.(nativeRef, (deps.now ?? Date.now)()))

/** Reads one transcript page through the parent session's provider. */
export const sessionSubagentPage = (deps: SessionsDeps, ref: SessionRef, id: string, cursor: string | null): Promise<SubagentPage | null> =>
  readSubagents<SubagentPage>(deps, ref, null, 'subagent page', (source, nativeRef) => source.subagentPage?.(nativeRef, id, cursor))

async function readSubagents<T>(
  deps: SessionsDeps,
  ref: SessionRef,
  empty: T | null,
  what: string,
  read: (source: SessionSource, nativeRef: string) => Promise<T | null> | undefined,
): Promise<T | null> {
  const resolved = resolveSession(deps.db, ref)
  const { provider, nativeRef } = 'run' in resolved ? resolved.run : resolved.outside
  const source = sourceOf(deps.sources, provider)
  if (!nativeRef || !source) return empty
  try {
    return (await read(source, nativeRef)) ?? empty
  } catch (err) {
    const message = `${what} read failed for ${provider} session ${nativeRef}: ${errorMessage(err)}`
    warnOnce(message, message, deps.log ?? console.warn)
    return null
  }
}

/** The session's thread from its record; null when it has none or the read failed (logged, and the view says so). */
export const threadOf = async (deps: SessionsDeps, provider: Provider, nativeRef: string): Promise<Thread | null> =>
  (await recordOf(deps, provider, nativeRef))?.thread ?? null

/** The session's thread and task list from its record; null when it has none or the read failed (logged). */
async function recordOf(deps: SessionsDeps, provider: Provider, nativeRef: string): Promise<ThreadRecord | null> {
  return (await readRecord(deps, provider, nativeRef)).record
}

/** The session's record, and whether its provider has none at all (`missing`), as against one it could not read. */
async function readRecord(deps: SessionsDeps, provider: Provider, nativeRef: string): Promise<{ record: ThreadRecord | null; missing: boolean }> {
  const source = sourceOf(deps.sources, provider)
  if (!source) return { record: null, missing: false }
  try {
    const path = await source.recordPath(nativeRef)
    if (!path) return { record: null, missing: true }
    return { record: await (source.readRecord ? source.readRecord(path) : readThreadRecord(path, source.parseThread, deps.home)), missing: false }
  } catch (err) {
    ;(deps.log ?? console.warn)(`[orbit] thread read failed for ${provider} session ${nativeRef}: ${errorMessage(err)}`)
    return { record: null, missing: false }
  }
}

/**
 * The task list the thread view pins, from the session's record, with the background jobs stored with the session as
 * they were last read, while they still count (liveBackgroundJobs, the board's own rule); a session that made no list
 * but runs jobs has one with no steps. Null when it has neither. Its turn is open while a run Orbit drives is active
 * or the record's last turn is in progress.
 */
function sessionTasks(
  record: ThreadRecord | null,
  lastTurn: string | null,
  active: boolean,
  stored: { jobs: BackgroundJob[]; recordActivityAt: string | null } | null,
  now: number,
): SessionTasks | null {
  const jobs = stored ? liveBackgroundJobs(stored.jobs, stored.recordActivityAt, now) : []
  if (!record?.tasks && jobs.length === 0) return null
  return { steps: record?.tasks ?? [], turnOpen: active || lastTurn === 'in_progress', jobs }
}

/** Where an outside session was started, as stored, else its provider's app. */
const whereStarted = (s: ExternalSession): StartedIn => (s.startedIn as StartedIn | null) ?? defaultStartedIn(s.provider)

/**
 * How Orbit replies to an outside session it only observes: continued in place, in the session's own record, unless
 * its record says it may be in use where it runs (continueBlock). A Claude session a live process holds (as last
 * read; replyToSession reads again at send) takes the reply into that process instead, whatever its turn is doing. A
 * desktop turn paused on a question waits for his answer there.
 */
function outsideReply(s: ExternalSession, now: number): ReplyMode {
  const route = outsideRoute(s)
  if (route.to === 'live') return { mode: 'continue', message: liveNote(route.where) }
  const where = whereStarted(s)
  if (s.provider === 'claude' && where === 'claude') {
    if (s.lastTurn === 'in_progress' && (s.awaitingUser || s.desktopAwaiting)) {
      return { mode: 'hold', message: `Waiting for you in ${OUTSIDE_PLACE[where]}: your reply sends once you answer there` }
    }
  }
  const outside = {
    startedIn: where,
    driven: false,
    lastTurn: s.lastTurn as NonNullable<Run['outside']>['lastTurn'],
    recordActivityAt: iso(s.recordActivityAt),
    sessionStartedAt: iso(s.startedAt ?? null),
    processRunning: s.processRunning,
    jobs: s.jobs,
  }
  const block = continueBlock({ outside }, now)
  if (!block) return { mode: 'continue', message: null }
  // Working or just active: it will be quiet soon, so the reply waits for that. An unreadable record never clears.
  if (block.reason === 'unreadable') return { mode: 'blocked', message: block.message }
  return { mode: 'hold', message: `${block.message}: your reply sends when it is quiet` }
}

/** A Claude session a live process held when last read: a reply goes into that process. */
const heldLive = (s: Pick<ExternalSession, 'provider' | 'processRunning'>): boolean => s.provider === 'claude' && s.processRunning === true

/** Why a Claude run cannot go to the Claude app now: Orbit is running a turn in it. */
export const CLAUDE_HANDOFF_BUSY = `Open it in ${OUTSIDE_PLACE.claude} once this turn ends, or stop the turn first: one app writes a session at a time.`
/** Why a Claude run cannot go to the Claude app now: a terminal is running it. */
export const CLAUDE_HANDOFF_TERMINAL = `This session is open in ${OUTSIDE_PLACE.terminal}. Quit it there (or run /desktop in it) to continue it in ${OUTSIDE_PLACE.claude}.`

/**
 * Why a run's Claude session cannot go to the Claude app now (Open in Claude, claudeResumeLink), or null when it can:
 * one process writes a session at a time. Never while Orbit runs a turn in it. One the Claude app already has (`filed`,
 * its session's row, names the app's own id) just opens there. Otherwise a process outside Orbit that holds it live, as
 * the reply routes read it, is a terminal's (Orbit cannot stop it), and so is an observed session its record shows
 * working or just written (continueBlock), however the registry read. Not a Claude run: null (its link is its app's own).
 */
export function claudeHandoffRefusal(
  run: Pick<Run, 'provider' | 'status' | 'outside'>,
  filed: Pick<ExternalSession, 'provider' | 'processRunning' | 'desktopSessionId'> | null,
  now = Date.now(),
): string | null {
  if (run.provider !== 'claude') return null
  if (isActive(run.status) && !isObserved(run)) return CLAUDE_HANDOFF_BUSY
  if (filed?.desktopSessionId) return null
  return (filed && heldLive(filed)) || continueBlock(run, now) ? CLAUDE_HANDOFF_TERMINAL : null
}

/** Why a run's Claude session cannot open in Orbit's terminal: a live process outside Orbit holds it. */
export const TERMINAL_HELD_ELSEWHERE = `This session is open in ${OUTSIDE_PLACE.terminal} or the Claude app. Quit it there to open it here`

/**
 * Why a run's session cannot open in Orbit's terminal, beyond what the supervisor checks (openTerminal): the run's
 * filed Claude session (`filed`) a live process outside Orbit holds, as last read. Null when nothing here stands in the way.
 */
export function agentTerminalRefusal(filed: Pick<ExternalSession, 'provider' | 'processRunning'> | null): string | null {
  return filed && heldLive(filed) ? TERMINAL_HELD_ELSEWHERE : null
}

/**
 * Who takes a reply to a session, as last known. `orbit`: Orbit's own process, resumed when need be. `live`: a live
 * process outside Orbit holds the Claude session (as last read), and the reply goes into its inbox. `codexApp`: the
 * Codex app holds the thread (Orbit's last send to it was refused for that), and the reply is queued there. `blocked`:
 * nothing may go now, and why. Only Orbit's own process runs slash commands (commandRefusal).
 */
type ReplyRoute = { to: 'orbit' } | { to: 'live'; where: StartedIn } | { to: 'codexApp' } | { to: 'blocked'; reason: string }

/** Whether the Codex app held a thread at Orbit's last send to it (RunSupervisor.appHolds); unknown reads as not. */
type AppHolds = (nativeRef: string) => boolean
const noAppHolds: AppHolds = () => false

/** An outside session's route: into the live process holding it, the Codex app's queue, else Orbit's. */
function outsideRoute(s: ExternalSession, appHolds: AppHolds = noAppHolds): ReplyRoute {
  if (heldLive(s)) return { to: 'live', where: whereStarted(s) }
  if (s.provider === 'codex' && appHolds(s.nativeRef)) return { to: 'codexApp' }
  return { to: 'orbit' }
}

/**
 * A run's route: between Orbit's turns, a live process holding the Claude session it was filed from (`filed`) takes
 * the reply; the Codex app's hold queues it; an observed session that may be in use where it runs, or a run with no
 * session to resume, takes none.
 */
function runRoute(run: Run, now: number, filed: ExternalSession | null, appHolds: AppHolds = noAppHolds, terminalHolds: (runId: string) => boolean = () => false): ReplyRoute {
  if (filed && heldLive(filed) && !isActive(run.status)) return { to: 'live', where: whereStarted(filed) }
  // Orbit's terminal holds it, and its TUI takes no reply from here (Claude's does, through its inbox, once it is live).
  if (terminalHolds(run.id)) return { to: 'blocked', reason: TERMINAL_HOLDS }
  if (run.provider === 'codex' && run.nativeRef !== null && appHolds(run.nativeRef)) return { to: 'codexApp' }
  if (isObserved(run)) {
    const block = continueBlock(run, now)
    if (block) return { to: 'blocked', reason: block.message }
  }
  if (isTerminal(run.status) && !run.nativeRef) return { to: 'blocked', reason: 'This session never started. Start a new one' }
  return { to: 'orbit' }
}

/** A message an agent sent would go somewhere other than a turn of Orbit's own (sendInOrbit), so nothing was sent. */
export class HeldElsewhereError extends Error {
  constructor() {
    super('Its session is held where Orbit does not run its turns (a terminal, or another app)')
  }
}

/**
 * Whether run `run`'s next turn goes on where Orbit does not run it (an agent's send or wait): replies
 * already held for its session go first, Orbit's terminal holds it, a live process outside Orbit holds the Claude
 * session it was filed from (as last read), or the Codex app holds its thread.
 */
export const heldElsewhere = (deps: SessionsDeps, run: Run, filed = filedLive(deps.db, run)): boolean => holderElsewhere(deps, run, filed) !== null

type BoardHolders = ReturnType<RunSupervisor['boardHolders']> & { replies: Set<string> }

/**
 * What would take a message to `run` instead of Orbit's own process: Orbit's terminal, the outside process its replies
 * still wait for, a live process outside Orbit, or the Codex app; null when nothing else holds it.
 */
function holderElsewhere(
  deps: SessionsDeps,
  run: Run,
  filed = filedLive(deps.db, run),
  own = ownOutsideSession(deps.db, { run }),
  holders?: BoardHolders,
): { to: 'terminal' } | { to: 'waiting' } | Extract<ReplyRoute, { to: 'live' | 'codexApp' }> | null {
  if (holders ? holders.terminals.has(run.id) : deps.supervisor.terminalHolds?.(run.id)) return { to: 'terminal' }
  if (own && (holders ? holders.replies.has(own.id) : deps.held?.waiting(own.id))) return { to: 'waiting' }
  const route = runRoute(run, Date.now(), filed, ref => holders?.codex.has(ref) ?? deps.supervisor.appHolds?.(ref) ?? false)
  return route.to === 'live' || route.to === 'codexApp' ? route : null
}

/** Ownership for board snapshots with the corresponding session rows already loaded. */
export function heldOnBoard(deps: SessionsDeps, run: Run, own: ExternalSession | null, holders?: BoardHolders): boolean {
  const filed = run.provider === 'claude' && !isActive(run.status) ? own : null
  return holderElsewhere(deps, run, filed, own, holders) !== null
}

/** Whether a reply on `route` goes to a process outside Orbit's (a live Claude one, or the Codex app). */
const goesElsewhere = (route: ReplyRoute): boolean => route.to === 'live' || route.to === 'codexApp'

/**
 * Sends `message` into run `run` as a turn of Orbit's own and nowhere else: an agent's send_to_session,
 * whose folder and permission checks hold only for Orbit's turns, and whose wait sees only those end. Rejects with
 * HeldElsewhereError, before anything is posted, where replyToSession would hand the message on (heldElsewhere, or a
 * live outside process found by probing now, as deliveredLive probes); and with the reason where the run takes no
 * reply. The Codex app's hold found only by the send's refusal rejects with it too, after the run recorded the message
 * (not queued in the app, and marked not sent). Orbit's own process takes a session Orbit started whose liveness is
 * unknown, as replyToSession's would.
 */
export async function sendInOrbit(deps: SessionsDeps, run: Run, message: UserMessage, beforeDelivery?: DeliveryGuard): Promise<void> {
  const filed = filedLive(deps.db, run)
  if (heldElsewhere(deps, run, filed)) throw new HeldElsewhereError()
  if (run.provider === 'codex' && run.nativeRef && isObserved(run) && await deps.codexTerminal?.state(run.nativeRef)) throw new HeldElsewhereError()
  const route = runRoute(run, Date.now(), filed)
  if (route.to === 'blocked') throw new Error(route.reason)
  if (filed) {
    const holder = deps.live ? await deps.live.holderNow(filed.nativeRef, filed.desktopSessionId) : null
    if (holder) throw new HeldElsewhereError()
    if (holder === null && !(run.origin === 'orbit' && !isObserved(run))) throw new Error(LIVENESS_UNKNOWN)
  }
  try {
    await deps.supervisor.continueRun(run.id, message, beforeDelivery)
  } catch (err) {
    if (!(err instanceof WriterHeldError)) throw err
    // Recorded before the hold refused it, it goes no further (replyToSession would queue it in the app): the log says
    // that message was not sent, and a wait on it says so (deliverySince).
    if (err.messageSeq !== undefined) appendEvent(deps.db, run.id, {
      type: 'delivery.uncertain', text: message.text, messageSeq: err.messageSeq,
      ...(beforeDelivery?.requiresFreshInputs ? { resend: 'none' } : {}),
    })
    const held = new HeldElsewhereError()
    throw err.messageSeq !== undefined || isRecorded(err) ? markRecorded(held) : held
  }
}

/** Why a slash command cannot go into a process outside Orbit's: only Orbit's own runs one; the others take text. */
const commandRefusal = (route: Extract<ReplyRoute, { to: 'live' | 'codexApp' }>): string =>
  route.to === 'live' ? commandHeldThere(route.where) : CODEX_COMMAND_HELD

/** The Claude session a run was filed from, when a live process holding it would take a reply: none while Orbit runs a turn. */
const filedLive = (db: DatabaseSync, run: Run): ExternalSession | null =>
  run.provider === 'claude' && !isActive(run.status) ? externalSessionOfRun(db, run.id) : null

/**
 * Whether the live process holding the session can still take a queued message: its turn runs. Once a turn ends the
 * CLI takes what is queued at once, so one still waiting then was dropped without a line saying so.
 */
const takesQueued = (s: ExternalSession): boolean => heldLive(s) && s.lastTurn === 'in_progress'

/**
 * The seam for a reply into a session its own app or CLI holds live: `deliver` puts it into that process (a Claude
 * session's inbox, a Codex thread's queue), never a second writer beside it. When it does not land, the reply is
 * refused with `fallback` (where to reply instead) and the composer keeps Chad's text.
 */
async function deliverLive<T>(deps: SessionsDeps, what: string, fallback: string, message: UserMessage, deliver: () => Promise<T>): Promise<T> {
  // A message handed to another process may be recorded by no event of Orbit's: its files are noted as named before
  // it goes, so the retention sweep keeps what that session's own record will point at.
  noteAttachmentRefs(deps.db, savedIds(message.images))
  try {
    return await deliver()
  } catch (err) {
    ;(deps.log ?? console.warn)(`[orbit] reply into live ${what} did not land: ${errorMessage(err)}`)
    throw new Error(fallback)
  }
}

/** Before a send that bypasses normal live delivery, recheck the holder even if the thread still shows a composer. */
async function checkSharedPrompt(deps: SessionsDeps, session: ExternalSession) {
  const holder = await deps.live?.holderNow(session.nativeRef, session.desktopSessionId)
  if (holder && holder.jobId) throw new Error(SHARED_PROMPT)
  return holder
}

/** A retry goes through the supervisor, which would resume the CLI beside a live holder. Leave the delivery open. */
export async function checkResend(deps: SessionsDeps, runId: string): Promise<void> {
  const session = externalSessionOfRun(deps.db, runId)
  if (session?.provider === 'codex' && await deps.codexTerminal?.state(session.nativeRef)) throw new Error(CODEX_MOVED)
  if (session?.provider !== 'claude') return
  const holder = await checkSharedPrompt(deps, session)
  if (holder == null) throw new Error(LIVENESS_UNKNOWN)
  if (holder) throw new Error(TERMINAL_HELD_ELSEWHERE)
}

/**
 * Before writing a Claude session's record: reads fresh whether a live process holds it (recorded, so the board and
 * thread view follow). Resolves to false when Orbit may write it; to true once the reply was delivered into the live
 * process instead. Rejects when that cannot be read.
 */
async function deliveredLive(
  deps: SessionsDeps,
  s: ExternalSession,
  message: UserMessage,
  shownAs: SessionRef,
  drivenRun = false,
  unknownWrites = false,
): Promise<boolean> {
  const holder = deps.live ? await deps.live.holderNow(s.nativeRef, s.desktopSessionId) : null
  // A session Orbit started and drives was Orbit's to write before anything could hold it, so not knowing writes it.
  if (holder === null && unknownWrites) return false
  if (holder === null) throw new Error(LIVENESS_UNKNOWN)
  // None holding it: a session Orbit drives continues in Orbit's own process, which the registry never counts, so its
  // reading becomes unknown; any other session is known gone.
  setClaudeRunning(deps.db, [s.nativeRef], holder !== false ? true : drivenRun ? null : false)
  if (holder === false) return false
  if (holder.jobId) throw new Error(SHARED_PROMPT)
  // Its inbox takes text, which would reach the model as typed: refused before posting, so the composer keeps it.
  if (message.command) throw new Error(commandRefusal({ to: 'live', where: whereStarted(s) }))
  // Refused only before it is posted; once posted it is sent, and its record confirms it in the background.
  const posted = await deliverLive(deps, `Claude session ${s.nativeRef}`, openThere(whereStarted(s)), message, () => holder.deliver(message))
  deps.deliveries?.track(sessionKey(shownAs), posted.seen, message)
  void posted.seen.then((shown) => {
    if (!shown) (deps.log ?? console.warn)(`[orbit] reply sent into live Claude session ${s.nativeRef} has not shown in its record yet`)
  })
  return true
}

/**
 * An outside session's status line: waiting on Chad (by its record, or with a hook-held approval, `held`), working while
 * its turn is live, or how its last turn ended where it runs.
 */
function outsideStatus(s: ExternalSession, held: boolean, now: number): SessionThread['status'] {
  const place = OUTSIDE_PLACE[whereStarted(s)]
  if (held || outsideWaitsOnChad(s)) return WAITING_FOR_YOU
  switch (s.lastTurn) {
    case 'in_progress':
      // A turn whose process is gone (or, for Codex, silent too long) never finishes: it stopped where it ran.
      return outsideTurnLive(s, now) ? WORKING : { text: `Stopped in ${place}`, tone: 'tertiary' }
    case 'failed':
      return { text: `Failed in ${place}`, tone: 'system-destructive' }
    case 'interrupted':
      return { text: `Stopped in ${place}`, tone: 'tertiary' }
    case 'completed':
      return { text: `Finished in ${place}`, tone: 'tertiary' }
    default:
      return { text: `Started in ${place}`, tone: 'tertiary' }
  }
}

/**
 * A run's reply mode, by its route (runRoute): continue, into the live process for a filed Claude session one holds
 * now; blocked while Chad's Stop is under way (main refuses a send then too) or when the route takes none.
 */
function runReply(run: Run, now: number, filed: ExternalSession | null, terminalHolds?: (runId: string) => boolean): ReplyMode {
  if (run.stopping) return { mode: 'blocked', message: STOPPING }
  const route = runRoute(run, now, filed, noAppHolds, terminalHolds)
  if (route.to === 'live') return { mode: 'continue', message: liveNote(route.where) }
  if (route.to === 'blocked') return { mode: 'blocked', message: route.reason }
  return { mode: 'continue', message: null }
}

/**
 * The last turn the thread view reads from a run's session record. One Orbit drives and runs no turn on reads its
 * stored in-progress turn as open only while the record was written lately (turnLive with no process signal: Orbit's
 * own process, which would be that signal, runs no turn): a turn its process left open at a crash or a stop is not running.
 */
function openTurn(run: Run, now: number): string | null {
  const o = run.outside
  if (!o) return null
  if (o.driven && !isActive(run.status) && o.lastTurn === 'in_progress' && !turnLive(null, o.recordActivityAt, now)) {
    return null
  }
  return o.lastTurn
}

/** How long a thread load waits on its folder checks before it answers without them. */
export const FOLDER_CHECK_WAIT_MS = 250

/**
 * How a thread view may read its session's folder on disk now. The view's reads are synchronous on the main thread, and
 * a first read of a guarded folder can wait on a macOS privacy prompt: a folder in one Orbit holds no grant for is read
 * as background work (from its path alone). When Chad opened the thread himself (`opened`: a click, not the view
 * restored at launch nor a reload), its root's check starts too (checkGuardedRoot): the prompt is his to answer, off
 * the main thread, and once the check gets in the grant is recorded, the rows reload, and this view reads the folder
 * again.
 */
function threadAccess(deps: SessionsDeps, folder: string | null, opened: boolean): Access {
  if (!folder || mayTouch('background', folder)) return 'user'
  if (opened) checkGuardedRoot(deps.folderChecks, folder, deps.home, (root) => deps.grantFolder?.(root), deps.log)
  return 'background'
}

/**
 * The named folders macOS keeps Orbit out of (folderChecks) whose checks answer within FOLDER_CHECK_WAIT_MS: a first
 * check can wait on a macOS privacy prompt until Chad answers it, and the thread must not wait with it. A root whose
 * check is still under way then (or already was, from an earlier load: that one is not waited on) is left out for now;
 * once it settles blocked, the thread `key` changed (threadChanged, once per root and thread however many loads ask), so
 * the view reads it again and finds the answer standing. A check that fails is logged and names nothing. A root a check
 * opened (folderChecks.opened, so not one merely missing) is Orbit's now, from Chad opening this thread: its grant is
 * recorded (grantFolder) whenever the check settles.
 */
async function blockedPromptly(deps: SessionsDeps, named: readonly string[], key: string): Promise<string[]> {
  const log = deps.log ?? console.warn
  const checks = deps.folderChecks
  const folders = named.map((name) => {
    const root = guardedPath(name, deps.home)
    const waited = !checks.pending(root)
    const blocked = checks
      .blocks(root)
      .then((answer) => {
        if (!answer && checks.opened(root)) deps.grantFolder?.(root)
        return answer
      })
      .catch((err: unknown) => {
        log(`[orbit] could not check whether macOS keeps Orbit out of ${name}: ${errorMessage(err)}`)
        return false
      })
    return { name, root, waited, blocked }
  })
  const waitedOn = Promise.all(folders.filter((f) => f.waited).map((f) => f.blocked))
  // Each check logs its own failure and answers false, so only the deadline can end this wait early.
  await withDeadline(waitedOn, FOLDER_CHECK_WAIT_MS, 'the folder checks are still under way').catch(() => {})
  // A check still under way is left out of this answer and tells the thread when it settles (whenSettled ignores the rest).
  for (const f of folders) {
    checks.whenSettled(f.root, key, (blocked) => {
      if (blocked) deps.threadChanged?.(key)
    })
  }
  const answered = folders.filter((f) => !checks.pending(f.root))
  const kept = await Promise.all(answered.map((f) => f.blocked))
  return answered.filter((_, i) => kept[i]).map((f) => f.name)
}

/** The interview instructions changed over time. The first message's trailing interview block stays out of the thread. */
function withoutInterview(text: string): string {
  if (!text.endsWith('\n</orbit_context>')) return text
  const start = text.lastIndexOf('<orbit_context>')
  return start >= 0 && text.startsWith(INTERVIEW_OPENER, start) ? text.slice(0, start).trimEnd() : text
}

/** Look only at the opening prompt. This works for an interview reopened after Orbit restarts. */
export function isAgentInterview(db: DatabaseSync, runId: string): boolean {
  const first = stmt(db, `SELECT json_extract(payload, '$.text') AS text FROM events
    WHERE run_id = ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'
    ORDER BY seq LIMIT 1`).get(runId)
  return typeof first?.text === 'string' && withoutInterview(first.text) !== first.text
}

/** The user items for what Orbit sent a run, oldest first. */
const sentItems = (db: SessionsDeps['db'], runId: string): ThreadItem[] =>
  recentUserMessages(db, runId, Number.MAX_SAFE_INTEGER)
    .reverse()
    .map((m, i) => ({
      kind: 'user',
      id: `sent-${i}`,
      text: i === 0 ? withoutInterview(m.text) : m.text,
      at: iso(m.at),
      ...withFiles(m.files ?? []),
    }))

// The file watcher may read an outside reply before the history scan sees its turn.
// A completion from an earlier scan cannot vouch for a newer or undated answer.
function completedOutsideAnswer(record: ThreadRecord | null, lastTurn: string | null, activity: string | null): boolean {
  // Codex's history time is rounded to seconds. Its rollout markers also distinguish turns within that second.
  if (record?.answerComplete !== undefined) return record.answerComplete
  if (lastTurn !== 'completed' || !activity) return false
  const answer = record?.thread.items.findLast((item) => item.kind === 'assistant')
  return !!answer?.at && Date.parse(answer.at) <= Date.parse(activity)
}

// A CLI can commit an answer before creating its file or appending the answer there. Only fill an
// empty first turn or the matching last question. The next native snapshot always replaces this view.
function earlyThread({ supervisor }: SessionsDeps, run: Run, thread?: Thread): Thread | undefined {
  if (isObserved(run) || run.stopping || (!isActive(run.status) && run.status !== 'idle')) return
  const tail = thread?.items.at(-1)
  if (tail && tail.kind !== 'user' && tail.kind !== 'tools') return
  const early = supervisor.earlyReply?.(run)
  if (!early) return
  const { prompt, reply } = early
  const text = withoutInterview(recordedMessageText(prompt))
  let items: ThreadItem[]
  if (tail && thread) {
    // Consecutive tool calls form a single row. They can be written before the first answer.
    const question = tail.kind === 'tools' ? thread.items.at(-2) : tail
    if (question?.kind !== 'user' || !question.at) return
    const when = Date.parse(question.at)
    if (!Number.isFinite(when) || when < early.sent || when > early.at || !sameReply(question.text, text)) return
    items = thread.items.slice()
    rememberThreadPrefix(thread.items, items, items.length)
  } else {
    if (!early.first || prompt.forkedFrom || run.origin !== 'orbit') return
    items = [{ kind: 'user', id: 'sent-0', text, at: iso(early.sent), ...withFiles(fileNames(prompt.images ?? [])) }]
  }
  items.push({ kind: 'assistant', id: 'early-' + early.answer, text: reply.text, at: iso(early.received) })
  return { ...thread, items }
}

async function runThread(deps: SessionsDeps, run: Run, now: number, shells: ShellRun[], shellsKey: string, opened: boolean, probe: boolean): Promise<SessionThread> {
  const { db, home } = deps
  const traits = PROVIDER_TRAITS[run.provider]
  const at = workFolderOf(db, run.provider, run.nativeRef, run.folder)
  // A provider that runs nowhere on this Mac (the dot) has no folder, whatever an older run of it recorded.
  const folder = traits.local ? run.folder : null
  const ways = runOpenWays(deps.sources, run)
  const { record, missing } = run.nativeRef ? await readRecord(deps, run.provider, run.nativeRef) : { record: null, missing: true }
  const own = externalSessionOfRun(db, run.id)
  const filed = run.provider === 'claude' ? own : null
  const key = sessionKey({ type: 'run', id: run.id })
  // A run that just started may not have written its record yet: its thread is empty, not unreadable. A failed run of
  // Orbit's whose provider has no record and that never had output (its start failed before the CLI had anything) shows
  // Orbit's own log: what was asked, and why it went no further. A record that exists but cannot be read stays unreadable.
  const logOnly = missing && run.status === 'failed' && !run.hasOutput && !isObserved(run)
  const early = record || missing ? earlyThread(deps, run, record?.thread) : undefined
  const read = early ?? record?.thread ?? (isActive(run.status) ? { items: [] } : logOnly ? { items: sentItems(db, run.id) } : null)
  // Orbit's own lines about the run (its notices), where they happened, so the thread says what the run log says. With
  // no record, its earlier failures too, since nothing else says why those tries went no further; the last is the
  // run's error, which the view shows at the thread's end.
  const notices = [...runNotices(db, run.id), ...(logOnly ? runNotices(db, run.id, ['run.failed']).slice(0, -1) : [])]
  const recorded = read && { ...read, items: withNotices(read.items, notices) }
  // What Orbit sent into it: its own messages to the run, and replies posted into the live process holding it.
  const { thread, queued } = queuedOf(recorded, isActive(run.status) || (filed !== null && takesQueued(filed)), () => [
    ...recentUserMessages(db, run.id).reverse(),
    ...(deps.deliveries?.sentTo(key) ?? []),
  ])
  const approvals = run.nativeRef ? (deps.approvals?.forSession(run.provider, run.nativeRef) ?? []) : []
  // Folders macOS keeps Orbit's own run out of; none for a session its own app runs (that app was blocked, not Orbit).
  // A refused folder Orbit can read was not macOS's doing (Codex's sandbox says "Operation not permitted" too).
  const named = record?.blockedFolders && !isObserved(run) ? record.blockedFolders : []
  const blocked = probe && named.length > 0 ? await blockedPromptly(deps, named, key) : []
  const access = threadAccess(deps, at, opened)
  const working = isActive(run.status) && !isObserved(run)
  const pending = listOpenPendingForRun(db, run.id)
  // The header counts hook approvals and live managed reviews as the board does.
  const held = approvals.length + Number(hasManagedReview(db, run.id))
  const kinds = openKinds(pending.map((p) => p.kind), held)
  const status = runHeader(run, kinds, now)
  // While its turn runs, the step its card shows (runStep), read for this run alone rather than with the whole board;
  // Orbit's events are read only while it drives that turn and the run's record does not already say. It shows exactly
  // while the header says Working: never while something waits on Chad, nor for an observed turn that stopped where it ran.
  const step = status === WORKING ? runStep(run, working && !run.outside?.step ? runTurnStep(db, run.id) : null) : undefined
  const observed = isObserved(run)
  const answerComplete = observed
    ? completedOutsideAnswer(record, run.outside.lastTurn, run.outside.recordActivityAt)
    : !early && (run.status === 'idle' || run.status === 'completed') && record?.answerComplete !== false
  const contextualReply = answerComplete && (observed
    ? own && outsideContextualReply(deps, own, record, thread)
    : deps.contextualReplies?.read({ type: 'run', id: run.id }, thread,
      (turn) => 'endSeq' in turn && !hasNewerTurnActivity(db, run.id, turn.endSeq)))
  return {
    ref: { type: 'run', id: run.id },
    provider: run.provider,
    title: runTitle(db, run),
    sync: run.sessionSync,
    renamable: run.nativeRef !== null,
    ...folderFields(folder, home, access, at, run.extraFolders),
    ...(await workFolderField(folder, at, home, access)),
    status,
    statusKind: status === WORKING ? 'working' : status === WAITING_FOR_YOU && runWaitingReason(run, kinds) ? 'needs_you' : null,
    working,
    answerComplete,
    ...(step ? { step } : {}),
    ...(contextualReply ? { contextualReply } : {}),
    stoppable: traits.stoppable,
    shell: traits.shell,
    thread,
    ...undeliveredField(db, run.id),
    queued,
    run,
    pending,
    approvals,
    sessionLink: runLink(run),
    opensIn: ways.url ? run.provider : null,
    ...threadReply(deps, working ? null : filed, ways.resume, runReply(run, now, filed, deps.supervisor.terminalHolds?.bind(deps.supervisor)), key, thread),
    // Replies held for the session it was filed from go first (sent from there, in order), then what waits in Orbit's run.
    held: [...(own ? (deps.held?.list(own.id) ?? []) : []), ...(deps.waitingFor?.(run.id) ?? [])],
    shells,
    shellsKey,
    // The jobs its record showed, observed or between Orbit's turns; none while a turn runs in Orbit.
    tasks: sessionTasks(record, openTurn(run, now), isActive(run.status), run.outside, now),
    ...ticketsField(run.nativeRef ? ticketsForSession(db, run.provider, run.nativeRef) : undefined),
    ...costField(runCost(run.nativeRef ? costOfSession(db, run.provider, run.nativeRef) : new Map(), run)),
    ...gitField(at ? gitProgressOf(db, at) : null),
    ...(blocked.length > 0 ? { blockedFolders: blocked } : {}),
  }
}


/** `{ delivery }`, the run's message Orbit cannot confirm was delivered, as its thread shows it; nothing when none is open. */
function undeliveredField(db: DatabaseSync, runId: string): { delivery?: UndeliveredMessage } {
  const open = openDeliveryMessage(db, runId)
  if (!open) return {}
  const { seq, event, message } = open
  return { delivery: { seq, text: withoutInterview(message?.text ?? event.text), images: message?.images ?? [], canResend: event.resend !== 'none' } }
}

function outsideContextualReply(deps: SessionsDeps, s: ExternalSession, record: ThreadRecord | null, thread: Thread | null) {
  const revision = threadRecordRevision(record)
  if (!revision || s.lastTurn !== 'completed') return
  return deps.contextualReplies?.read({ type: 'outside', id: s.id }, thread,
    // Codex can append token counts after completion without changing the answer or the turn.
    (turn) => 'recordRevision' in turn && (turn.turnId && record?.completedTurnId
      ? turn.turnId === record.completedTurnId
      : turn.recordRevision === revision))
}

/**
 * What the thread view shows for one session. An outside session already filed (replied to) shows as its run, with
 * the run's ref, so the view moves to it. Rejects an unknown session. `opened` when Chad opened the view himself just
 * now (threadAccess); a view restored at launch and every reload are not.
 */
export async function sessionThread(deps: SessionsDeps, ref: SessionRef, { opened = false, probe = true }: { opened?: boolean; probe?: boolean } = {}): Promise<SessionThread> {
  const now = (deps.now ?? Date.now)()
  const resolved = resolveSession(deps.db, ref)
  const shellsKey = shellsKeyOf(deps.db, resolved)
  const shells = deps.shells?.list(shellsKey) ?? []
  if ('run' in resolved) {
    const view = await runThread(deps, resolved.run, now, shells, shellsKey, opened, probe)
    return probe ? withCodexTerminal(deps, view, resolved.run.nativeRef) : view
  }
  const s = resolved.outside
  const at = workFolderOf(deps.db, s.provider, s.nativeRef, s.folder)
  const ways = openWays(deps.sources, s)
  const record = await recordOf(deps, s.provider, s.nativeRef)
  const access = threadAccess(deps, at, opened)
  const approvals = deps.approvals?.forSession(s.provider, s.nativeRef) ?? []
  const { thread, queued } = queuedOf(record?.thread ?? null, takesQueued(s), () => deps.deliveries?.sentTo(sessionKey(ref)) ?? [])
  const status = outsideStatus(s, approvals.length > 0, now)
  const answerComplete = completedOutsideAnswer(record, s.lastTurn, iso(s.recordActivityAt))
  const contextualReply = answerComplete ? outsideContextualReply(deps, s, record, thread) : undefined
  const quietAt = s.recordActivityAt === null ? 0 : s.recordActivityAt + OUTSIDE_QUIET_MS
  const activity = s.recordActivityAt ?? s.lastActivityAt
  // Like sessionPlacement, a quiet pin returns to Recent even if its last turn was waiting.
  const idle = now - activity >= RECENT_MS || (status !== WORKING && status !== WAITING_FOR_YOU)
  const unread = idle && thread?.items.length &&
    (s.seenAt === null || s.seenAt < activity)
  const view: SessionThread = {
    ref,
    ...(unread ? { unseenOutside: { at: activity, turnId: s.waitingTurnId } } : {}),
    ...(quietAt > now && quietAt - now <= OUTSIDE_QUIET_MS ? { quietAt } : {}),
    provider: s.provider,
    title: outsideTitle(s),
    sync: s.sessionSync,
    renamable: true,
    ...folderFields(s.folder, deps.home, access, at),
    ...(await workFolderField(s.folder, at, deps.home, access)),
    status,
    statusKind: status === WORKING ? 'working' : status === WAITING_FOR_YOU ? 'needs_you' : null,
    working: false,
    answerComplete,
    ...(contextualReply ? { contextualReply } : {}),
    // While its header says Working (its record's last turn runs live, waiting on no one), the step its card shows.
    ...(s.step && status === WORKING ? { step: s.step } : {}),
    stoppable: PROVIDER_TRAITS[s.provider].stoppable,
    shell: PROVIDER_TRAITS[s.provider].shell,
    thread,
    queued,
    run: null,
    pending: [],
    approvals,
    sessionLink: runLink(s),
    opensIn: ways.url ? s.provider : null,
    ...threadReply(deps, s, ways.resume, outsideReply(s, now), sessionKey(ref), thread),
    held: deps.held?.list(s.id) ?? [],
    shells,
    shellsKey,
    tasks: sessionTasks(record, s.lastTurn, false, { jobs: s.jobs, recordActivityAt: iso(s.recordActivityAt) }, now),
    ...ticketsField(ticketsForSession(deps.db, s.provider, s.nativeRef)),
    ...costField(rowCost(costOfSession(deps.db, s.provider, s.nativeRef), s.provider, s.nativeRef)),
    ...gitField(at ? gitProgressOf(deps.db, at) : null),
  }
  return probe ? withCodexTerminal(deps, view, s.nativeRef) : view
}

/** Only a verified, loaded thread bypasses the quiet period. The working server remains the sole writer. */
async function withCodexTerminal(deps: SessionsDeps, view: SessionThread, id: string | null): Promise<SessionThread> {
  if (view.provider !== 'codex' || !id) return view
  if (view.run && !isObserved(view.run)) {
    const command = await deps.codexResume?.(id)
    if (command) return { ...view, codexTerminal: 'orbit', resumeCommand: command }
    if (view.working) return view
  }
  if (!view.resumeCommand) return view
  const state = await deps.codexTerminal?.state(id)
  if (!state) return view
  const queued = [...view.queued, ...(deps.codexTerminal?.queued?.(id) ?? [])]
  if (state === 'readonly') return { ...view, queued, resumeCommand: null, reply: { mode: 'blocked', message: CODEX_MOVED } }
  const waiting = state === 'waiting'
  return {
    ...view, queued, codexTerminal: waiting ? 'waiting' : 'external',
    ...(state === 'active' ? { answerComplete: false } : {}),
    resumeCommand: `${view.resumeCommand} --remote unix://`,
    reply: waiting ? { mode: 'blocked', message: CODEX_WAITING } : { mode: 'continue', message: state === 'active' ? 'Sends to your current Codex turn' : 'Shared with your Codex terminal' },
  }
}

/**
 * Where a session's shell commands (`!cmd`) are kept: under its outside session when it has one (its own, or the one
 * its run was filed from), so filing it never moves them and either card shows the same; else under its run.
 */
const shellsKeyOf = (db: DatabaseSync, resolved: ResolvedSession): string => {
  const own = ownOutsideSession(db, resolved)
  return sessionKey(own ? { type: 'outside', id: own.id } : { type: 'run', id: (resolved as { run: Run }).run.id })
}

/** Where the shell commands of the session a ref names are kept (shellsKeyOf). Rejects an unknown session. */
export const shellKey = (deps: Pick<SessionsDeps, 'db'>, ref: SessionRef): string => shellsKeyOf(deps.db, resolveSession(deps.db, ref))

/** Why a shell command is refused beside a session whose provider runs none (PROVIDER_TRAITS). */
export const SHELL_NOT_HERE = "Shell commands don't run beside your dot: their output would go into its conversation"

/**
 * The folder a session's shell commands run in: where it works now (workFolderOf, as its worktree badge reads it: a
 * worktree it moved into), else where it started (its run's, else its record's). A done cleanup that removes the
 * worktree drops it (dropWorkFoldersIn), so badge and commands go back together; one removed outside Orbit falls back to
 * where it started, the folder a reply resumes it in. Rejects when unknown or gone, and for a provider that runs no
 * shell commands (the dot: their output would post into its conversation).
 */
export function sessionFolder(deps: Pick<SessionsDeps, 'db'>, ref: SessionRef): string {
  const resolved = resolveSession(deps.db, ref)
  const { provider, nativeRef, folder } = 'run' in resolved ? resolved.run : resolved.outside
  if (!PROVIDER_TRAITS[provider].shell) throw new Error(SHELL_NOT_HERE)
  if (!folder) throw new Error("Orbit does not know this session's folder, so it cannot run a command there")
  const at = workFolderOf(deps.db, provider, nativeRef, folder) ?? folder
  if (isFolder(at)) return at
  assertFolder(folder)
  return folder
}

/** A reply refused after a run recorded it (its log shows the message and its images): those images stay. */
export class RecordedReplyError extends Error {}

/** Only the composer may consume an unsent draft handed to a durable retry card.
 * Preserve the refusal for attachment and shell ownership before crossing IPC. */
export function savedReply(from: SessionRef, err: unknown) {
  if (err instanceof RecordedReplyError && err.cause instanceof GeminiReplySavedError) {
    return { ...from, savedForRetry: true as const }
  }
  throw err
}

/**
 * Continues a run Orbit drives (or takes over through the supervisor's guard). A continue that fails is recorded on
 * the run like any other; when the Codex app holds the thread (the supervisor leaves the run as it was), the reply is
 * queued for the app to run instead.
 */
async function continueAndMap(deps: SessionsDeps, runId: string, message: UserMessage): Promise<SessionRef> {
  try {
    await deps.supervisor.continueRun(runId, message)
  } catch (err) {
    // A refusal after the run recorded the reply (a Stop's, a dot's send that failed) keeps its images with that record;
    // the app holding the thread is handled below.
    if (!(err instanceof WriterHeldError)) throw isRecorded(err) ? new RecordedReplyError(errorMessage(err), { cause: err }) : err
    // The run recorded the reply before the hold refused the resume (that refusal is how Orbit learns the app holds
    // the thread): a refusal from here on keeps its images. A command queued on the thread would reach the model as
    // text, so it goes no further (the supervisor recorded that it was not sent).
    if (message.command) throw new RecordedReplyError(commandRefusal({ to: 'codexApp' }))
    try {
      const nativeRef = getRun(deps.db, runId)?.nativeRef
      if (!nativeRef) throw new Error(CODEX_WRITER_HELD)
      await deliverToLiveCodexThread(deps, nativeRef, message)
    } catch (queued) {
      throw new RecordedReplyError(errorMessage(queued))
    }
  }
  return { type: 'run', id: runId }
}

/**
 * The seam for a reply into a Codex thread the Codex app holds: queued on the thread (no writer lock needed) for the
 * app to run as its next turn, never a second writer. When the queue is missing or refuses, the reply is refused
 * with opening the Codex app instead, and the composer keeps Chad's text.
 */
async function deliverToLiveCodexThread(deps: SessionsDeps, threadId: string, message: UserMessage): Promise<void> {
  const queue = deps.codexQueue
  if (!queue) throw new Error(CODEX_WRITER_HELD)
  await deliverLive(deps, `Codex thread ${threadId}`, CODEX_WRITER_HELD, message, () => queue(threadId, message))
}

/** The model a session's record names when it is one of its provider's in Orbit's catalog, else that provider's default. */
async function recordedModel(deps: SessionsDeps, provider: Provider, nativeRef: string): Promise<string> {
  try {
    const model = findModel((await deps.supervisor.readHistory(provider, nativeRef))?.model, provider)
    if (model) return model.id
  } catch (err) {
    ;(deps.log ?? console.warn)(`[orbit] history read failed for ${provider} session ${nativeRef}: ${errorMessage(err)}`)
  }
  return DEFAULT_MODEL[provider].model
}

/**
 * What a command target names, for the command catalog: a run or session's provider, folder and run, and whether a
 * live process outside Orbit holds it (a Claude session a reply would go into through its inbox, as last read; a Codex
 * thread whose last send the Codex app's hold refused, `appHolds`); or a provider and folder as given. Rejects an
 * unknown run or session.
 */
export async function resolveCommandTarget(
  db: DatabaseSync,
  target: CommandTarget,
  appHolds: (nativeRef: string) => boolean = () => false,
): Promise<ResolvedTarget> {
  if ('provider' in target && 'folder' in target) {
    // A new Scratch session lists what it would in any scratch folder: their root's, which holds no project commands.
    let folder = target.folder
    if (folder === SCRATCH) mkdirSync((folder = scratchRoot()), { recursive: true })
    return { provider: target.provider, folder, runId: null, heldElsewhere: false }
  }
  const resolved = resolveSession(db, 'runId' in target ? { type: 'run', id: target.runId } : target.session)
  if ('outside' in resolved) {
    const s = resolved.outside
    return { provider: s.provider, folder: s.folder ?? '', runId: null, heldElsewhere: goesElsewhere(outsideRoute(s, appHolds)) }
  }
  const run = resolved.run
  return { provider: run.provider, folder: run.folder, runId: run.id, heldElsewhere: goesElsewhere(runRoute(run, Date.now(), filedLive(db, run), appHolds)) }
}

/**
 * Why a reply to the session cannot be sent now, found before its message is accepted (nothing saved): an unknown
 * session, or an outside session no live process could take it into whose reply is blocked. Throws with the reason.
 */
export function refuseReplyEarly(deps: SessionsDeps, ref: SessionRef): void {
  const resolved = resolveSession(deps.db, ref)
  if (!('outside' in resolved) || resolved.outside.provider === 'claude') return
  const reply = outsideReply(resolved.outside, (deps.now ?? Date.now)())
  if (reply.mode === 'blocked') throw new Error(reply.message)
}

/**
 * Sends a reply from the thread view, its message already accepted (acceptMessage), and resolves to the ref the view
 * shows next. A run continues. An outside session is filed and continued in place, in its own record,
 * behind the takeover guard; replying never copies a session (New session's Fork does). A Claude session (desktop or
 * terminal), or the run it was filed as, is read for a live holder first: one a live process holds is never resumed
 * beside it, and the reply goes into that process. Rejects with the reason when it may not reply now: with
 * RecordedReplyError once a run has recorded it, else before anything recorded it. A held reply is sent this way once
 * its session is quiet.
 */
export async function replyToSession(deps: SessionsDeps, ref: SessionRef, reply: Reply, liveCodex = false): Promise<SessionRef> {
  const resolved = resolveSession(deps.db, ref)
  // The outside session a reply may be held for: this one, or the one this run was filed from.
  const own = ownOutsideSession(deps.db, resolved)
  const { command } = reply
  // A command its provider cannot run as given (a bare /goal) is refused now, before it is held or the session filed.
  if (command) deps.supervisor.checkMessage?.('run' in resolved ? resolved.run.provider : resolved.outside.provider, { text: reply.text, images: reply.images, command })
  // A command goes alone, as typed: the shell output it would carry waits for the next message that is not one (a held
  // reply keeps its own; what came with this reply goes back to the session's).
  const keepShells = (shells: readonly ShellRun[] | undefined) => {
    if (command && shells?.length) deps.shells?.restore(shellsKeyOf(deps.db, resolved), shells)
  }
  keepShells(reply.shells)
  // What goes out, as Claude Code records shell mode: the commands a reply held for the session carried (it is being
  // replaced, or failed and the session was filed meanwhile; their output cannot be typed again), then this reply's,
  // then Chad's words.
  const heldShells = (!command && own && deps.held?.get(own.id)?.shells) || []
  // The `/name` words read from Chad's words where they entered main (mentioned) stay with them, shell output or not.
  const message: UserMessage = command
    ? { text: reply.text, images: reply.images, ...withCommand(reply) }
    : {
      text: withShellContext([...heldShells, ...(reply.shells ?? [])], reply.text),
      images: reply.images, ...withCommand(reply),
      ...(reply.composerRequest && { composerRequest: reply.composerRequest }),
    }
  // Only human replies enter the terminal. Agent sends continue through sendInOrbit. A detached live
  // composer must never silently start a replacement session, or retry an uncertain post via another route.
  const target = 'run' in resolved ? resolved.run : resolved.outside
  const observed = 'outside' in resolved || isObserved(resolved.run)
  if (target.provider === 'codex' && target.nativeRef && (observed || liveCodex) && deps.codexTerminal) {
    if (own && deps.held?.waiting(own.id)) {
      if (liveCodex) throw new Error('An earlier reply is waiting. Let it finish before sending another.')
    } else {
      try {
        if (await deps.codexTerminal.send(target.nativeRef, message)) {
          if (own) deps.held?.clear(own.id)
          return ref
        }
      } catch (err) {
        if (err instanceof UnconfirmedTerminalSend) throw new RecordedReplyError(err.message)
        throw err
      }
    }
  }
  if (liveCodex) throw new Error(CODEX_MOVED)
  // A reply replaces the one held for the session; a command's keeps its shell output for the next message.
  const clearHeld = (id: string) => {
    keepShells(deps.held?.get(id)?.shells)
    deps.held?.clear(id)
  }
  // A command's shell output went back to the session's above, so a held reply does not carry it too.
  const toHold: Reply = command ? { ...reply, shells: [] } : reply
  // Replies already waiting for the session (or the one it was filed from) go first: this one waits behind them, in the
  // order typed, each keeping its own shell output, and the check that sends them runs now. Only a first one that
  // failed is replaced (Chad is trying again).
  if (own && deps.held?.waiting(own.id)) {
    if ('outside' in resolved) {
      const mode = outsideReply(own, (deps.now ?? Date.now)())
      if (mode.mode === 'blocked') throw new Error(mode.message)
    }
    // A stale composer must keep its draft even when a previous reply is queued.
    if (own.provider === 'claude') await checkSharedPrompt(deps, own)
    deps.held.hold(own.id, toHold)
    void deps.held.sendDue()
    return ref
  }
  if ('run' in resolved) {
    const run = resolved.run
    // A turn Orbit runs in it now: the supervisor owns that process. Otherwise another live process holding it (the
    // registry never counts Orbit's own children, running or just stopped) takes the reply; Orbit's idle child never
    // writes beside it.
    const filed = filedLive(deps.db, run)
    if (!filed && own?.provider === 'claude' && isObserved(run)) await checkSharedPrompt(deps, own)
    // Once the reply is sent (or recorded before a refusal), the held reply's commands went with it.
    const carriedHeld = () => {
      if (heldShells.length) deps.held?.dropShells(own!.id)
    }
    try {
      const to = filed && (await deliveredLive(deps, filed, message, ref, !isObserved(run), run.origin === 'orbit' && !isObserved(run))) ? ref : await continueAndMap(deps, run.id, message)
      carriedHeld()
      return to
    } catch (err) {
      if (err instanceof RecordedReplyError) carriedHeld()
      throw err
    }
  }
  let s = resolved.outside
  if (s.provider === 'claude') {
    if (await deliveredLive(deps, s, message, ref)) {
      clearHeld(s.id)
      return ref
    }
    s = { ...s, processRunning: false }
  }
  const mode = outsideReply(s, (deps.now ?? Date.now)())
  if (mode.mode === 'blocked') throw new Error(mode.message)
  if (mode.mode === 'hold') {
    if (!deps.held) throw new Error(mode.message)
    deps.held.hold(s.id, toHold)
    return ref
  }
  clearHeld(s.id)
  let filed: SessionRef | undefined
  try {
    const run = await fileOutsideSession(deps.db, s.id, {
      readHistory: (provider, nativeRef) => deps.supervisor.readHistory(provider, nativeRef),
      ...(deps.log ? { log: deps.log } : {}),
    })
    filed = { type: 'run', id: run.id }
    return await continueAndMap(deps, run.id, message)
  } catch (err) {
    // Filing committed even if delivery failed. The success path already follows the returned run.
    if (filed) deps.threadChanged?.(sessionKey(ref), { movedTo: filed, replyError: errorMessage(err) })
    // Refused before the session recorded it: the held reply's commands wait for the next message instead.
    if (!(err instanceof RecordedReplyError)) deps.shells?.restore(sessionKey({ type: 'outside', id: s.id }), heldShells)
    throw err
  }
}

/** How often held replies are checked while any waits: the quiet a hold waits for passes without any record write. */
const HELD_CHECK_MS = 15_000

/**
 * Replies Chad sent while a session was mid-turn (or just active) where it runs, by outside session id, sent once the
 * session may be replied to: checked when the outside sessions change and on a timer while any waits. They wait in the
 * outbox (Outbox, kind 'outside'), so a crash or quit keeps them, and they go once Orbit is back. A sent reply tells the
 * thread view where it went (the run now driving the session). Each session's replies wait in the order sent, one entry
 * each but for plain replies sent one after another, which join into one; a slash command is always its own entry, never
 * joined with text either side. One entry goes per check; one being sent stays first (`sending`), and one that failed
 * stays first with why until Send again (retry) or a reply that replaces it. One that cannot go (a file it carries is
 * gone, its provider hidden or missing) fails so, never sent; one whose session is gone is dropped.
 */
export class HeldReplies {
  private outbox: Outbox | null = null
  private deps: SessionsDeps | null = null
  private sending = false
  /** Sends go out: once `ready` (bind) settled, so nothing goes before the launch check settled the runs. */
  private live = false
  private timer: ReturnType<typeof setInterval> | null = null

  private readonly checkMs: number
  /**
   * Settles once the launch's provider detection finished, so providerShown answers from it (a missing provider is not
   * read as shown): nothing goes before.
   */
  private readonly providersKnown: Promise<unknown> | undefined

  constructor(
    private readonly broadcast: (event: ChangeEvent) => void,
    opts: { checkMs?: number; providersKnown?: Promise<unknown> } = {},
  ) {
    this.checkMs = opts.checkMs ?? HELD_CHECK_MS
    this.providersKnown = opts.providersKnown
  }

  /**
   * The sessions it sends through, and the outbox it holds replies in (with what the last Orbit left). It sends nothing
   * before, nor before `ready` (the launch's start, which settles the runs a reply may continue) and provider detection
   * (providersKnown) settled.
   */
  bind(deps: SessionsDeps, ready?: Promise<unknown>): void {
    this.deps = deps
    this.outbox = new Outbox(deps.db, 'outside')
    const go = () => {
      this.live = true
      this.tick()
      void this.sendDue()
    }
    // A launch whose start failed sends nothing: it is about to close, and what waits stays for the next. Detection
    // failing only lets them go.
    const gates = [ready, this.providersKnown?.catch(() => {})].filter((p) => p !== undefined)
    if (gates.length > 0) void Promise.all(gates).then(go, () => {})
    else {
      this.live = true
      this.tick()
    }
  }

  /** Whether the session's first entry waits to go (none on its way, none failed). */
  private due(id: string): boolean {
    return this.outbox?.list(id)[0]?.state === 'waiting'
  }

  /** Forgets one entry and its saved files (but for those a run's log shows). */
  private drop(id: string, entry: OutboxEntry): void {
    this.discard(entry)
    this.outbox!.remove(id, entry)
  }

  /** The session's entries not being sent now, in order. */
  private queue(id: string): OutboxEntry[] {
    return (this.outbox?.list(id) ?? []).filter((e) => e.state !== 'sending')
  }

  /** What waits for the session, each entry its own (a failed one with why), in the order they go. */
  list(id: string): HeldReply[] {
    return this.queue(id).map((entry) => ({
      ...shownReply(entry),
      ...(entry.error === SHARED_PROMPT && entry.row !== null ? { failedId: entry.row } : {}),
    }))
  }

  /** After replying in Claude, discard just that failed reply, never a newer one. */
  dismiss(id: string, row: number): void {
    const first = this.queue(id)[0]
    if (first?.row !== row || first.error !== SHARED_PROMPT) return
    this.drop(id, first)
    const runId = this.deps && getExternalSession(this.deps.db, id)?.runId
    if (runId) this.broadcast({ kind: 'sessions', runIds: [runId] })
    else this.broadcast({ kind: 'outside', outsideIds: [id] })
    this.tick()
  }

  /** Whether a reply waits for the session to send it, or is being sent (not counting one that failed). */
  waiting(id: string): boolean {
    return (this.outbox?.list(id) ?? []).some((e) => e.state !== 'failed')
  }

  /** Board ownership checks only sessions with entries, including ones currently being sent. */
  boardWaiting(): Set<string> {
    return new Set(this.outbox?.keys().filter(id => this.waiting(id)))
  }

  /** All that waits for the session at once: its entries' texts as paragraphs, files and shell output, and why the first failed. */
  get(id: string): HeldReply | null {
    const [first, ...rest] = this.list(id)
    if (!first) return null
    return { ...rest.reduce<HeldReply>((all, r) => holdReply(all, r), holdReply(null, first)), error: first.error }
  }

  /**
   * Holds a reply behind those waiting; a plain reply after a plain one joins it (holdReply), a command never joins. A
   * failed first one alone is replaced (Chad is trying again), all but its shell commands; with replies waiting behind
   * it, it stays (Send again, retry) and the new one goes behind them. Checked before anything changes: refused, the
   * queue and its files stay as they were.
   */
  hold(id: string, message: Reply): void {
    const outbox = this.outbox
    if (!outbox) throw new Error('Orbit is not ready to hold replies yet')
    const queue = this.queue(id)
    const replaced = queue.length === 1 && queue[0]!.error ? queue[0]! : null
    // Its shell output cannot be typed again: it goes with what is sent next.
    if (replaced) message = { ...message, shells: [...(replaced.message.shells ?? []), ...(message.shells ?? [])] }
    const last = replaced ? undefined : queue.at(-1)
    const joins = last !== undefined && !last.error && !last.message.command && !message.command
    // Joined, the two go as one message: refused when that one would pass a message's limits.
    if (joins) checkMessageFiles([...last.message.images, ...message.images].map((i) => savedBytes(i.path)))
    if (replaced) this.drop(id, replaced)
    const { error: _none, ...joined } = holdReply(joins ? shownReply(last) : null, message)
    if (joins) outbox.update(last, { message: joined })
    else outbox.push(id, { ...joined, ...withCommand(message) })
    this.tick()
  }

  /** Send again on the session's failed first reply: it goes at the next check, then those behind it, in order. */
  retry(id: string): void {
    const first = this.queue(id)[0]
    if (!first?.error) return
    this.outbox!.update(first, { error: null })
    this.broadcast({ kind: 'thread', key: sessionKey({ type: 'outside', id }) })
    this.tick()
    void this.sendDue()
  }

  /** Removes the saved files of a held reply that will never be sent, unless a run's log shows them (`recorded`). */
  private discard(entry: OutboxEntry): void {
    if (!entry.message.recorded && entry.message.images.length > 0) void discardAttachments(entry.message.images, this.deps?.log)
  }

  /** Forgets the shell commands the held replies carried, once another reply took them (keeping their text and why one failed). */
  dropShells(id: string): void {
    for (const entry of this.queue(id)) this.outbox!.update(entry, { message: { ...entry.message, shells: [] } })
  }

  /** Forgets the held replies (a reply sent directly replaces them), and their saved files with them. */
  clear(id: string): void {
    for (const entry of this.queue(id)) this.drop(id, entry)
    this.tick()
  }

  /** Sends the first held reply of each session that may now be replied to; a failed send keeps it first, with why. */
  async sendDue(): Promise<void> {
    const { deps, outbox } = this
    if (!deps || !outbox || !this.live || this.sending) return
    this.sending = true
    try {
      for (const id of outbox.keys()) {
        const s = getExternalSession(deps.db, id)
        if (!s) {
          // Its session is gone, so nothing can show or send what waits for it, failed ones included. Nothing is on its
          // way while a check runs: every entry is in the queue.
          this.clear(id)
          continue
        }
        if (!this.due(id)) continue
        const reply = outbox.list(id)[0]!
        const key = sessionKey({ type: 'outside', id })
        // Checked before the quiet: a reply that can never go says so now, rather than wait on a session that may never settle.
        const refused = cannotGo(reply.message, deps.providerShown?.(s.provider) ?? true)
        if (refused) {
          outbox.update(reply, { error: refused })
          this.broadcast({ kind: 'thread', key })
          continue
        }
        if (outsideReply(s, (deps.now ?? Date.now)()).mode === 'hold') continue
        // On its way: a message Chad sends meanwhile waits behind the rest, for the next check.
        const sending = outbox.sendSignal(id, reply)
        try {
          const { shells, recorded: _recorded, ...message } = reply.message
          const to = await replyToSession({ ...deps, held: undefined }, { type: 'outside', id }, { ...message, shells: shells ?? [] })
          outbox.remove(id, reply)
          this.broadcast({ kind: 'thread', key, movedTo: to, sent: reply.message.text })
        } catch (err) {
          // A quit under way refused it: it waits, stored, and goes once Orbit is back.
          if (errorMessage(err) === QUITTING) {
            outbox.update(reply, { error: null })
            continue
          }
          // Recorded before the refusal, its commands reached the session: kept again, they would go out twice. Its
          // files are in the run's log now, so they stay (`recorded`) when the reply is replaced or dropped.
          const recorded = err instanceof RecordedReplyError ? { message: { ...reply.message, shells: [], recorded: true as const } } : {}
          outbox.update(reply, { error: errorMessage(err), ...recorded })
          this.broadcast({ kind: 'thread', key })
          if (s.runId) this.broadcast({ kind: 'thread', key: sessionKey({ type: 'run', id: s.runId }) })
          ;(deps.log ?? console.warn)(`[orbit] held reply to session ${id} failed: ${errorMessage(err)}`)
        } finally {
          sending.done()
          // A failed delivery can still have filed the session, changing parent links on either list.
          const runId = getExternalSession(deps.db, id)?.runId
          if (runId && !s.runId) this.broadcast({ kind: 'outside' })
          if (runId) this.broadcast({ kind: 'sessions', runIds: [runId] })
          else this.broadcast({ kind: 'outside', outsideIds: [id] })
        }
      }
    } finally {
      this.sending = false
      this.tick()
    }
  }

  /** Runs the check timer while a reply waits to be sent, and stops it when none does. */
  private tick(): void {
    const waiting = this.live && (this.outbox?.keys() ?? []).some((id) => this.due(id))
    if (waiting && !this.timer) {
      this.timer = setInterval(() => void this.sendDue(), this.checkMs)
      this.timer.unref?.()
    } else if (!waiting && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Stops the timer (tests, quit). */
  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

/** A closable file watch: fs.watch's FSWatcher, or a fake in tests. */
export interface FileWatch {
  close(): void
}

type WatchRecord = string | { path: string; refresh: () => void }

export interface WatchDeps {
  /** The record file of a session, or null when none exists yet. */
  resolve(ref: SessionRef): Promise<WatchRecord | null>
  inView?: () => boolean
  /** Watches one file; `onChange` on every write, `onGone` when the watch ends by itself (an error, the file replaced). */
  watchFile(path: string, onChange: () => void, onGone: () => void): FileWatch
  broadcast(event: ChangeEvent): void
  debounceMs?: number
  retryMs?: number
  /** How many short retries a record not found yet gets before only `refresh` (a sessions change) looks again. */
  retries?: number
}

interface Watched {
  ref: SessionRef
  refresh?: () => void
  deferred?: boolean
  watch: FileWatch | null
  debounce: ReturnType<typeof setTimeout> | null
  retry: ReturnType<typeof setTimeout> | null
  tries: number
  resolving: boolean
}

/**
 * The records the thread view is watching, one file watch per session key. A write broadcasts { kind: 'thread', key }
 * once per DEBOUNCE window. A record not found yet (a run that just started) is looked for again a few times shortly
 * after and on each sessions change. Read only: nothing here writes to a provider's store.
 */
export class SessionWatches {
  private watched = new Map<string, Watched>()

  constructor(private deps: WatchDeps) {}

  /** Starts watching a session's record; watching one already watched is a no-op. */
  async watch(ref: SessionRef): Promise<void> {
    const key = sessionKey(ref)
    if (this.watched.has(key)) return
    const entry: Watched = { ref, watch: null, debounce: null, retry: null, tries: 0, resolving: false }
    this.watched.set(key, entry)
    await this.attach(key, entry)
  }

  unwatch(ref: SessionRef): void {
    const key = sessionKey(ref)
    const entry = this.watched.get(key)
    if (!entry) return
    this.watched.delete(key)
    this.stop(entry)
  }

  /** Looks again for every watched record not found yet: a run's session may have just written its first line. */
  refresh(): void {
    for (const [key, entry] of this.watched) if (!entry.watch) void this.attach(key, entry)
  }

  /** A late accounting write may be the only change while the thread is hidden. */
  resume(): void {
    for (const entry of this.watched.values()) if (entry.deferred) this.refreshRecord(entry)
  }

  private refreshRecord(entry: Watched): void {
    if (!entry.refresh) return
    entry.deferred = this.deps.inView?.() === false
    if (!entry.deferred) entry.refresh()
  }

  /** Stops every watch (the window closed, or Orbit is quitting). */
  closeAll(): void {
    for (const entry of this.watched.values()) this.stop(entry)
    this.watched.clear()
  }

  /** Whether a session (its sessionKey) is open in the thread view now. */
  watching(key: string): boolean {
    return this.watched.has(key)
  }

  /** The keys watched right now, for tests. */
  keys(): string[] {
    return [...this.watched.keys()]
  }

  private stop(entry: Watched): void {
    entry.watch?.close()
    entry.watch = null
    if (entry.debounce) clearTimeout(entry.debounce)
    if (entry.retry) clearTimeout(entry.retry)
    entry.debounce = entry.retry = null
  }

  private async attach(key: string, entry: Watched): Promise<void> {
    if (entry.resolving || entry.watch) return
    entry.resolving = true
    let record: WatchRecord | null
    try {
      record = await this.deps.resolve(entry.ref)
    } catch {
      record = null
    } finally {
      entry.resolving = false
    }
    // Unwatched (or closed) while the path was being looked up.
    if (this.watched.get(key) !== entry || entry.watch) return
    if (record) {
      const path = typeof record === 'string' ? record : record.path
      try {
        entry.watch = this.deps.watchFile(path, () => this.changed(key, entry), () => this.gone(key, entry))
        if (entry.retry) clearTimeout(entry.retry)
        entry.retry = null
        if (typeof record !== 'string') {
          entry.refresh = record.refresh
          if (!entry.debounce) this.refreshRecord(entry)
        }
        return
      } catch {
        entry.watch = null
      }
    }
    this.scheduleRetry(key, entry)
  }

  private scheduleRetry(key: string, entry: Watched): void {
    if (entry.retry || entry.tries >= (this.deps.retries ?? 30)) return
    entry.tries++
    entry.retry = setTimeout(() => {
      entry.retry = null
      void this.attach(key, entry)
    }, this.deps.retryMs ?? 2_000)
  }

  private changed(key: string, entry: Watched): void {
    if (this.watched.get(key) !== entry || entry.debounce) return
    entry.debounce = setTimeout(() => {
      entry.debounce = null
      if (this.watched.get(key) !== entry) return
      this.refreshRecord(entry)
      this.deps.broadcast({ kind: 'thread', key })
    }, this.deps.debounceMs ?? 150)
  }

  /** The watch ended by itself (the file was replaced or removed): look for the record again. */
  private gone(key: string, entry: Watched): void {
    if (this.watched.get(key) !== entry) return
    entry.watch?.close()
    entry.watch = null
    delete entry.refresh
    delete entry.deferred
    entry.tries = 0
    this.changed(key, entry)
    void this.attach(key, entry)
  }
}

/** The path a session's thread is read from, for watching: an outside session's record, or a run's own. Rejects an unknown session. */
export async function recordPathOf(
  deps: Pick<SessionsDeps, 'db' | 'sources'>, ref: SessionRef, onCopilotIdle?: (nativeRef: string) => void,
): Promise<WatchRecord | null> {
  const resolved = resolveSession(deps.db, ref)
  const { provider, nativeRef } = 'run' in resolved ? resolved.run : resolved.outside
  if (!nativeRef) return null
  // A compressed record too: never written again, so its watch never fires, but watched, it is not looked for again
  // as a missing one is; its watch ends once it is removed, and the record is looked for then.
  const path = (await sourceOf(deps.sources, provider)?.recordPath(nativeRef)) ?? null
  if (!path || provider !== 'copilot' || !onCopilotIdle || !('run' in resolved)) return path
  // Copilot can append final accounting after a turn or while the thread is closed.
  // Active turns already get a single named read at turn end.
  const id = resolved.run.id
  return { path, refresh: () => {
    const run = getRun(deps.db, id)
    if (run?.nativeRef === nativeRef && !isActive(run.status)) onCopilotIdle(nativeRef)
  } }
}
