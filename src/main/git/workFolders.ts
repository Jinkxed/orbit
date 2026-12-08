import { errorMessage } from '../../shared/errors'
import { mayTouchInBackground } from '../backgroundAccess'
import { exists, sizeOf } from '../fsErrors'
import { inBatches } from '../outside/observe'
import { claudeTranscriptPath } from '../outside/thread/claude'
import { claudeProjectsDir, claudeTranscriptFile, readClaudeCwd, SESSION_ID_RE } from '../providers/claude/history'
import type { FollowedSession } from '../store/workFolders'
import { GIT_RECENT_MS } from './progress'

export interface WorkFolderDeps {
  /** Claude sessions active since `since` (epoch ms), once per ref (the store's followedSessions). */
  sessions: (since: number) => FollowedSession[]
  /** Records where a session works now; true when that changed (the store's setWorkFolder). */
  set: (session: FollowedSession, folder: string) => boolean
  /** Drops the working folders of sessions not in `listed` (native refs); true when any went (pruneWorkFolders). */
  prune: (listed: string[]) => boolean
  /** Claude's projects folder, where transcripts are kept. Default: claudeProjectsDir. */
  projectsDir?: () => string
  /** Default: transcriptOf. */
  find?: (session: FollowedSession, projectsDir: string) => Promise<string | null>
  /** Default: readClaudeCwd. */
  read?: (path: string, size: number) => Promise<string | null>
  /** The transcript's size, null when it is not there. Default: sizeOf. */
  size?: (path: string) => Promise<number | null>
  now?: () => number
  log?: (message: string) => void
}

/** What a follower remembers of one session: the activity it was visited at, its transcript as last read, a failure logged. */
interface Followed {
  activity: number
  path?: string
  size?: number
  failure?: string
}

/**
 * A session's transcript: where the CLI keeps it for the folder it works in, then the one it started in (both the CLI's
 * own resolved cwd, named as it names project folders, claudeTranscriptFile; it moves a session's transcript into the
 * project folder of a worktree it entered), else wherever claudeTranscriptPath finds it.
 */
export async function transcriptOf(session: FollowedSession, projectsDir: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(session.nativeRef)) return null
  for (const folder of new Set([session.workFolder ?? session.folder, session.folder])) {
    const path = claudeTranscriptFile(projectsDir, folder, session.nativeRef)
    if (await exists(path)) return path
  }
  return claudeTranscriptPath(session.nativeRef)
}

/**
 * Where a Claude session that started in `folder` works now, read from its transcript for Chad's own click (a done
 * cleanup): the follower's stored folder (`workFolder`, looked in first as transcriptOf does) is gone once the session
 * is no longer followed (GIT_ACTIVE_MS), missing while background work may not read Claude's projects folder, and stale
 * for one that moved meanwhile. Null when its transcript is not found or names no folder.
 */
export async function readWorkFolder(nativeRef: string, folder: string, workFolder: string | null): Promise<string | null> {
  const path = await transcriptOf({ nativeRef, folder, workFolder, activity: 0 }, claudeProjectsDir())
  if (!path) return null
  const size = await sizeOf(path)
  return size === null ? null : readClaudeCwd(path, size)
}

/**
 * Follows the folder each recent Claude session works in now, from its transcript (readClaudeCwd): a session started in
 * a main checkout that entered a worktree works there, and its git chip and worktree badge follow it. A transcript is
 * read again only once its size changed (the CLI only appends to one). A session idle over GIT_RECENT_MS is visited
 * once per launch; one whose transcript was not found, or failed to read, is tried again only once its activity
 * moved. Nothing is read while background work may not touch Claude's projects folder; every session is then due once
 * it may. A read that fails changes nothing and is logged once while it fails the same way.
 */
export class WorkFolderFollower {
  private followed = new Map<string, Followed>()
  private log: (message: string) => void

  constructor(private deps: WorkFolderDeps) {
    this.log = deps.log ?? ((m) => console.warn(m))
  }

  /**
   * One pass over the sessions active since `since`, until `stopped`; true when any session's working folder changed
   * or went.
   */
  async follow(since: number, stopped: () => boolean = () => false): Promise<boolean> {
    const sessions = this.deps.sessions(since)
    const listed = sessions.map((s) => s.nativeRef)
    let changed = this.deps.prune(listed)
    const projectsDir = (this.deps.projectsDir ?? claudeProjectsDir)()
    if (!mayTouchInBackground(projectsDir)) return changed
    const keep = new Set(listed)
    for (const ref of this.followed.keys()) if (!keep.has(ref)) this.followed.delete(ref)
    const now = (this.deps.now ?? Date.now)()
    const due = sessions.filter((s) => {
      const known = this.followed.get(s.nativeRef)
      if (!known) return true
      return now - s.activity <= GIT_RECENT_MS && (known.path !== undefined || known.activity !== s.activity)
    })
    await inBatches(due, stopped, async (session) => {
      if (await this.visit(session, projectsDir, stopped)) changed = true
    })
    return changed
  }

  /** Reads where one session works now and stores it, unless `stopped` by then; true when that changed. */
  private async visit(session: FollowedSession, projectsDir: string, stopped: () => boolean): Promise<boolean> {
    const { nativeRef } = session
    const state: Followed = { ...this.followed.get(nativeRef), activity: session.activity }
    this.followed.set(nativeRef, state)
    try {
      const path = await (this.deps.find ?? transcriptOf)(session, projectsDir)
      const size = path ? await (this.deps.size ?? sizeOf)(path) : null
      if (!path || size === null) {
        delete state.path
        return false
      }
      if (state.path === path && state.size === size) return false
      const cwd = await (this.deps.read ?? readClaudeCwd)(path, size)
      if (stopped()) return false
      Object.assign(state, { path, size, failure: undefined })
      return cwd !== null && this.deps.set(session, cwd)
    } catch (err) {
      delete state.path
      const message = `[orbit] reading where session ${nativeRef} works failed: ${errorMessage(err)}`
      if (state.failure !== message) this.log(message)
      state.failure = message
      return false
    }
  }
}
