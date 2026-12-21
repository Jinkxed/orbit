import { codexTrackerGuidance } from '../tickets/policy'
import type { DatabaseSync } from 'node:sqlite'
import { errorMessage } from '../../shared/errors'
import { sharedCodex } from '../providers/codex/sharedTerminal'
import type { CodexAdapter } from '../providers/codex/adapter'
import type { ChangeEvent } from '../../shared/types'
import { LiveDeliveries } from '../sessions'
import type { SessionsDeps } from '../sessions'
import { replyHash, trustOrbitPosters, type OrbitPoster } from '../providers/claude/history'
import { isRecord } from '../../shared/guards'
import { claudeHeldOnly, setClaudeRunning } from '../store/external'
import { getSetting, setSetting } from '../store/settings'
import { deliverToClaude, inboxText } from './deliver'
import { backgroundJob, claudeSessionsRegistryDir, ClaudeLiveness, runningHostSessions, type SessionHolder } from './liveness'
import { claudeTranscriptPath } from './thread/claude'

/**
 * The setting that keeps the processes Orbit posted replies from, as {pid, start, end} (epoch ms) with the hashes of
 * the replies each posted (`sent`), oldest first: a reply from an earlier launch stays Orbit's, only for the time that
 * process was Orbit's and only for text it sent.
 */
export const ORBIT_POSTERS_KEY = 'outside.orbitPosters'
/** How many of those processes are kept. */
const ORBIT_POSTERS_MAX = 50
/** How many sent-reply hashes each keeps, newest. */
const SENT_MAX = 500

/** The processes Orbit posted replies from, as kept; none when unset or unreadable. */
function keptPosters(db: DatabaseSync): OrbitPoster[] {
  let v: unknown
  try {
    v = JSON.parse(getSetting(db, ORBIT_POSTERS_KEY) ?? '[]')
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  return v.flatMap((p): OrbitPoster[] => {
    if (!isRecord(p)) return []
    const { pid, start, end, sent } = p
    const hashes = Array.isArray(sent) ? sent.filter((h): h is string => typeof h === 'string') : []
    return Number.isInteger(pid) && (pid as number) > 0 && typeof start === 'number' && typeof end === 'number'
      ? [{ pid: pid as number, start, end, sent: hashes }]
      : []
  })
}

/** Keeps this process's window as used up to `at` (a post, or the quit), with what it sent, replacing its earlier entry. */
function keepPoster(db: DatabaseSync, self: Omit<OrbitPoster, 'end'>, at: number): void {
  const others = keptPosters(db).filter((p) => p.pid !== self.pid || p.start !== self.start)
  setSetting(db, ORBIT_POSTERS_KEY, JSON.stringify([...others, { ...self, end: at }].slice(-ORBIT_POSTERS_MAX)))
}

export interface LiveRepliesDeps {
  db: DatabaseSync
  codex: Pick<CodexAdapter, 'queueMessage'> & Partial<Pick<CodexAdapter, 'sharedResumeCommand'>>
  /** Opens a link in its app (shell.openExternal). */
  openExternal: (url: string) => Promise<void>
  /** A Claude session's liveness changed in the store (the board and thread view should follow). */
  onChange: (refs: string[]) => void
  /** Tells the renderer a thread changed (a reply sent into a live session showed, or did not in time). */
  broadcast: (event: ChangeEvent) => void
  /** Pids of Orbit's own CLI children (ClaudeAdapter.ownPids): never read as another process holding a session. */
  ownPids?: () => ReadonlySet<number>
  /** The holders of sessions a live process now holds, as each liveness read finds them (LivenessDeps.onStarted). */
  onStarted?: (started: SessionHolder[]) => void
  /** This process as a poster: its pid and when it started (epoch ms). Default: Orbit's own. */
  self?: { pid: number; start: number }
  now?: () => number
  log?: (message: string) => void
}

/**
 * Live replies: which Claude sessions a live CLI holds (desktop or terminal), kept in the store as it changes, and how
 * a reply reaches a session its own app or CLI holds: a Claude session's inbox, a Codex thread's queue (then the
 * Codex app is woken to run it now; without the link it looks within 10 s). Nothing writes beside a live process.
 */
export function liveReplies(deps: LiveRepliesDeps): {
  liveness: ClaudeLiveness
  replies: Pick<SessionsDeps, 'live' | 'codexQueue' | 'deliveries' | 'codexTerminal' | 'codexResume'>
  /** Orbit is quitting: its window as a poster ends now. */
  quit: () => void
  /**
   * Records `text` as posted by this process, before it is posted: the CLI records this process as the message's
   * verified sender, and the text is Orbit's (orbitReplies).
   */
  rememberPost: (text: string) => void
} {
  const log = deps.log ?? console.warn
  const now = deps.now ?? Date.now
  const self: Omit<OrbitPoster, 'end'> = { ...(deps.self ?? { pid: process.pid, start: Math.floor(performance.timeOrigin) }), sent: [] }
  // Replies Orbit posted on earlier launches stay its own in the record, each for its own process's window; this
  // process's is open while it runs.
  trustOrbitPosters([...keptPosters(deps.db), { ...self, end: null }])
  let posted = false
  const rememberPost = (text: string): void => {
    const hash = replyHash(text)
    self.sent = [...self.sent.filter((h) => h !== hash), hash].slice(-SENT_MAX)
    trustOrbitPosters([{ ...self, end: null }])
    keepPoster(deps.db, self, now())
    posted = true
  }
  const liveness = new ClaudeLiveness({
    registryDir: claudeSessionsRegistryDir,
    hostSessions: runningHostSessions,
    ...(deps.ownPids ? { ownPids: deps.ownPids } : {}),
    ...(deps.onStarted ? { onStarted: deps.onStarted } : {}),
    // What an earlier launch stored stands only until the registry is read: then every session it does not show held
    // is gone.
    onFirstRead: (held) => {
      const gone: string[] = []
      if (claudeHeldOnly(deps.db, held, gone) > 0) deps.onChange(gone)
    },
    onChange: (started, gone, attachmentChanged) => {
      if (setClaudeRunning(deps.db, started, true) + setClaudeRunning(deps.db, gone, false) > 0 || attachmentChanged.length) {
        deps.onChange([...started, ...gone, ...attachmentChanged])
      }
    },
  })
  return {
    rememberPost,
    quit: () => {
      if (posted) keepPoster(deps.db, self, now())
    },
    liveness,
    replies: {
      codexTerminal: sharedCodex(undefined, (id) => codexTrackerGuidance(deps.db, id)),
      codexResume: async (id) => (await deps.codex.sharedResumeCommand?.(id)) ?? null,
      deliveries: new LiveDeliveries(deps.broadcast),
      live: {
        backgroundJob: (ref) => backgroundJob(liveness.holder(ref)),
        holderNow: async (nativeRef, desktopSessionId) => {
          const snap = await liveness.refresh(desktopSessionId ? [desktopSessionId] : [])
          if (!snap) return null
          if (!snap.isRunning(nativeRef, desktopSessionId)) return false
          // The holder this reading found, delivered to as is (a desktop session found only by ps has none: refused).
          const holder = snap.holders.get(nativeRef) ?? null
          return {
            jobId: backgroundJob(holder),
            deliver: async (message) => {
              // Before posting: the CLI records this process as the reply's verified sender, and the text it posts
              // (inboxText, images as their paths) is Orbit's.
              rememberPost(inboxText(message))
              return deliverToClaude({}, holder, await claudeTranscriptPath(nativeRef), message)
            },
          }
        },
      },
      codexQueue: async (threadId, message) => {
        await deps.codex.queueMessage(threadId, message)
        await deps.openExternal(`codex://threads/wake/${encodeURIComponent(threadId)}`).catch((err: unknown) => {
          log(`[orbit] waking the Codex app for thread ${threadId} failed; it runs the reply on its next queue check: ${errorMessage(err)}`)
        })
      },
    },
  }
}
