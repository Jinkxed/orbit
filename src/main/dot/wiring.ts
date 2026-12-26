import type { DatabaseSync } from 'node:sqlite'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, type DotStatus, dotUpdatesOn } from '../../shared/dot'
import { errorMessage } from '../../shared/errors'
import type { ChangeEvent, OutsideRow } from '../../shared/types'
import type { DotBoard } from '../outside/file'
import type { CodexCaller } from '../providers/codex/pages'
import type { DotAdapter } from '../providers/dot/adapter'
import { type DotUpdatesClock, SYSTEM_CLOCK } from '../clock'
import { codexAuthStatus, type DotAccount, type DotTokens, DotTokenSource, NotSignedInError } from '../providers/dot/auth'
import { DotClient } from '../providers/dot/client'
import type { DotPrimary, DotRoom } from '../providers/dot/types'
import { dotStanding } from '../standing/dot'
import type { StandingReader } from '../standing/types'
import { getSetting } from '../store/settings'
import { agentWork } from '../store/todos'
import { dotRunOf, listOpenPendingForRun } from '../store/runs'
import { observeAppTitle } from '../store/sessionTitles'
import { coalesced } from '../serial'
import { type DotAccountApi, DotConnection } from './connection'
import { type CodexAccount, DotService, type StartDotSync } from './service'
import { DotUpdates } from './updates'

/** How long a run of room changes (the dot renamed, its avatar changed) waits before the dot is looked up again, once. */
export const DOT_ROOM_REFRESH_MS = 30_000

/** How long a burst of board changes waits before Orbit's updates read the board, once. */
export const DOT_UPDATES_CHECK_MS = 3_000

/**
 * Whether this launch looks for the ChatGPT dot: one on the real data root (no ORBIT_HOME), or one that asks
 * (ORBIT_DOT=1). Tests, smoke and checks run on a data root of their own, and never reach chatgpt.com.
 */
export const looksForDot = (env: NodeJS.ProcessEnv): boolean => !env['ORBIT_HOME'] || env['ORBIT_DOT'] === '1'

export interface DotWiringDeps {
  db: DatabaseSync
  adapter: Pick<DotAdapter, 'connect' | 'disconnect' | 'attach' | 'postText' | 'notice' | 'letGo' | 'setStatus'>
  /** The Codex binary whose sign-in the dot uses; null when Codex is not installed. */
  codexBinary(): Promise<string | null>
  /**
   * Orbit's Codex app-server connection (the Codex adapter's call), which the dot's ChatGPT sign-in is read over
   * (codexAuthStatus). A call it cannot make rejects, and the dot's status says why.
   */
  codex: CodexCaller
  /** Orbit's version, for the `Orbit/<version>` user agent. */
  version: string
  /** Orbit's data root, where the room's mirror is kept. */
  dataRoot: string
  broadcast(e: ChangeEvent): void
  /** Whether this launch may look for the dot (looksForDot); when not, it reads as off. */
  allowed: boolean
  /**
   * The board's rows of sessions (outsideRows and runRows, as the board reads them): what Orbit's
   * updates to the dot watch.
   */
  rows(): OutsideRow[]
  /** What the dot's Agents entry shows may have changed: the Agents tab reads it again (StandingHub.invalidate). */
  standingChanged?(): void
  /**
   * The client and the sign-in, for tests; the defaults reach chatgpt.com with Codex's sign-in. Each dot connection's
   * calls go through the client bound to the account it was found for and to the connection (boundTo). `tokens` is
   * given the hook a change of the signed-in account or person calls (DotTokenSource's onAccountChange).
   */
  api?: DotAccountApi
  tokens?: (onAccountChange: () => void) => DotTokens
  /** The service's, the updates', the tasks' and the room-change clock, and how often running tasks are read, for tests. */
  clock?: DotUpdatesClock
  taskPollMs?: number
  log?: (message: string) => void
}

/** The dot's parts, as the app reaches them (wireDot). */
export interface DotWiring {
  service: DotService
  /** Its Agents entry (dotStanding). */
  standing: StandingReader
  /** Its delegated tasks as the board shows them, while it is connected; null otherwise. */
  board(): DotBoard | null
  /**
   * Every task id the dot's rooms named this launch, kept while it looks again or is gone (BoardRowOptions.dotTaskIds):
   * a row of one is the dot's own work.
   */
  taskIds(): ReadonlySet<string>
  /**
   * Hears every change Orbit broadcasts: a board change ('outside', 'sessions') or the dot's own ('dot') has the updates
   * read the board again (once per DOT_UPDATES_CHECK_MS), and the dot's own, or one to its run, has its Agents entry
   * read again.
   */
  onChange(e: ChangeEvent): void
  /** A setting was written: `dot.enabled` decides the dot again, `dot.updates` turns its updates on or off. */
  onSettingChanged(key: string): void
  /**
   * Codex's sign-in changed (its app-server said account/updated or account/login/completed): the dot is decided again
   * for whoever is signed in now, looked up again only when that is someone else.
   */
  accountChanged(): void
  /** Stops the sync, its tasks and the updates (Orbit quitting); the adapter lets go first, closing nothing. */
  dispose(): void
}

/** What board() hangs on in a status: the room of a ready dot, else nothing. */
const boardKey = (status: DotStatus): string => (status.state === 'ready' ? status.roomId : '')

/**
 * The dot's parts, built (nothing starts until the service's refresh): Codex's sign-in, read over Orbit's own Codex
 * connection, as the token source (which looks the dot up again whenever it finds someone else signed in), the client
 * (each lookup and each connection's sync, tasks and adapter calls bound to the account the dot was found for, so a
 * call never goes out as someone else), the adapter told each status the service settles on, and the service with a
 * sync that, for the room it is started on, makes one DotConnection (the service, this wiring and the adapter hold that
 * same object) that mirrors it (DotMirror under the data root), keeps it current (DotSync), follows the tasks it
 * delegates (DotTasks, read once the initial read is mirrored, then on each mirror change), hands it to the adapter,
 * and takes back the dot's run on that room when there is one: its name as the run's, and the adapter attached to it
 * so its typing and confirmations reach it. A room change from the socket looks the dot up again (once per
 * DOT_ROOM_REFRESH_MS); a Codex sign-in change (accountChanged, or the token source finding someone else) decides it
 * again, one at a time. Orbit's updates to the dot (DotUpdates) post through the adapter while `dot.updates` is on and the dot is ready; turned off, the dot off or gone, or another
 * account or room known (DotService.destination), they drop what was queued; the dot's tasks this launch named (gathered
 * as found, updates on or off) never have a line, even while it looks again or after its room was dropped. An ended
 * connection's client sends nothing more (DotConnection.end). What fails in the tasks or the updates, an error of the
 * dot's and a failure of its sync are logged,
 * said in the dot's thread when it has a run, and shown in Settings > Experimental until they work again. A status change
 * that changes board() (the dot ready on a room, or not) is broadcast as 'outside' and 'sessions' too, so the board
 * re-reads its fold and jobs. Its Agents entry is read again only on the dot's own changes: its status, its mirror, its
 * typing, its tasks, and its run's.
 */
export function wireDot(deps: DotWiringDeps): DotWiring {
  let disposed = false
  const clock = deps.clock ?? SYSTEM_CLOCK
  /** Codex's sign-in may have changed: the dot is decided again, one decision at a time (one more if asked meanwhile). */
  const signInChanged = coalesced(
    async () => {
      await service.refresh('sign-in')
    },
    { stopped: () => disposed },
  )
  const refreshNow = (): void => {
    if (!disposed) void signInChanged()
  }
  const tokens = deps.tokens?.(refreshNow) ?? new DotTokenSource((refresh) => codexAuthStatus(deps.codex, refresh), Date.now, refreshNow)
  const client = deps.api ?? new DotClient({ tokens, version: deps.version })
  const log = deps.log ?? ((m: string) => console.warn(m))
  const standingChanged = () => deps.standingChanged?.()
  /** The running connection; null once it ended. */
  let current: DotConnection | null = null
  /**
   * Every task id the dot's rooms named this launch, gathered as each is found (whether or not updates are on), and kept
   * while the dot looks again or is gone: its work stays its own.
   */
  const taskIds = new Set<string>()

  /** A run of room changes looks the dot up again once, DOT_ROOM_REFRESH_MS after its first. */
  let lookTimer: unknown = null
  const lookAgain = (): void => {
    if (lookTimer !== null || disposed) return
    lookTimer = clock.setTimeout(() => {
      lookTimer = null
      if (!disposed) return service.refresh()
    }, DOT_ROOM_REFRESH_MS)
  }

  /** Said in the log and the dot's thread. */
  const tell = (message: string): void => {
    log(`[orbit] ${message}`)
    deps.adapter.notice(message)
  }

  const startSync: StartDotSync = (primary, room, events, identity) => {
    // Every call this connection makes (its sync, its tasks, the adapter's posts and answers) is made as its account alone.
    const connection: DotConnection = new DotConnection(identity, room, {
      client,
      dataRoot: deps.dataRoot,
      version: deps.version,
      tasks: {
        // The dot's row (its jobs), the Codex threads folded under it, and its Agents entry changed.
        onChange: () => {
          // A task snapshot can remove previously folded children. The callback has no delta.
          deps.broadcast({ kind: 'sessions' })
          deps.broadcast({ kind: 'outside', pairedWithSessions: true })
          standingChanged()
        },
        onError: (message) => service.warn('tasks', message),
        onNamed: (id) => taskIds.add(id),
        ...(deps.clock ? { clock: deps.clock } : {}),
        ...(deps.taskPollMs ? { pollMs: deps.taskPollMs } : {}),
      },
      onEnd: (reason) => {
        if (current === connection) current = null
        // A failure keeps the dot's confirmations open for the next connection to reconcile; anything else closes them.
        deps.adapter.disconnect(reason, connection)
      },
    })
    current = connection
    const { sync, tasks } = connection
    let started: Promise<void>
    try {
      sync.on('changed', standingChanged)
      sync.on('typing', standingChanged)
      sync.on('live', events.live)
      sync.on('health', events.health)
      sync.on('room', lookAgain)
      deps.adapter.connect(connection)
      adopt(primary, room)
      // Its failure is the start's, which the service says (and ends this connection for).
      started = connection.start()
    } catch (err) {
      // It never reached the service, which ends only what it holds: it ends here, and the start fails.
      connection.end('failed')
      throw err
    }
    // The tasks are read once the initial page is mirrored (an earlier launch's messages with it), then on each change.
    void started.then(
      () => {
        if (connection.ended) return
        sync.on('changed', () => void tasks.scan())
        void tasks.scan()
      },
      () => {},
    )
    return { connection, started }
  }

  /** The dot's run on this room, when Chad already has one: named after the dot, and attached to the adapter. */
  const adopt = (primary: DotPrimary, room: DotRoom): void => {
    const run = dotRunOf(deps.db, room.id)
    if (!run) return
    try {
      observeAppTitle(deps.db, 'dot', room.id, primary.name, true)
    } catch (err) {
      console.warn(`[orbit] could not name the dot's session: ${errorMessage(err)}`)
    }
    deps.adapter.attach(run.id)
  }

  const codexAccount = async (): Promise<CodexAccount> => {
    if ((await deps.codexBinary()) === null) return { state: 'missing' }
    let identity: DotAccount
    try {
      const { accountId, userId } = await tokens.current()
      identity = { accountId, ...(userId !== undefined ? { userId } : {}) }
    } catch (err) {
      if (err instanceof NotSignedInError) return { state: 'signed-out' }
      throw err
    }
    return { state: 'signed-in', account: identity }
  }

  /** The board as last broadcast: a change of it is told to the board's readers too. */
  let boardSeen = ''
  const service: DotService = new DotService({
    getSetting: (key) => (deps.allowed ? getSetting(deps.db, key) : key === DOT_ENABLED_KEY ? 'off' : null),
    codexAccount,
    api: {
      primary: (account) => client.boundTo(account).primary(),
      room: (roomId, account) => client.boundTo(account).room(roomId),
    },
    startSync,
    // The adapter refuses a message waiting for the dot as soon as a lookup settles without one.
    settled: (status) => deps.adapter.setStatus(status),
    broadcast: () => {
      deps.adapter.setStatus(service.status())
      deps.broadcast({ kind: 'dot' })
      const key = boardKey(service.status())
      if (key === boardSeen) return
      // Switching rooms can change task ownership and parent links on either list.
      boardSeen = key
      deps.broadcast({ kind: 'outside', pairedWithSessions: true })
      deps.broadcast({ kind: 'sessions' })
    },
    notice: tell,
    ...(deps.clock ? { clock: deps.clock } : {}),
  })

  /** Whether Orbit's updates are wanted: `dot.updates` on and the dot not off or gone. */
  const updatesOn = (): boolean => dotUpdatesOn(getSetting(deps.db, DOT_UPDATES_KEY)) && !['off', 'none'].includes(service.status().state)
  const updates = new DotUpdates({
    rows: deps.rows,
    send: async (text, requestId) => {
      await deps.adapter.postText(text, requestId)
      service.warn('updates', null)
    },
    agentWork: () => agentWork(deps.db),
    // Dropped only when turned off, or the dot is off or gone; looking again or a passing failure keeps the queue.
    enabled: updatesOn,
    ready: () => service.status().state === 'ready',
    onError: (err) => service.warn('updates', `Orbit could not send your dot an update: ${errorMessage(err)}`),
    // What is queued is for one account's dot and room: another drops it.
    destination: () => service.destination(),
    ...(deps.clock ? { clock: deps.clock } : {}),
  })

  /** The board read once a burst of changes settles, DOT_UPDATES_CHECK_MS after its first. */
  let checkTimer: unknown = null
  const checkSoon = (): void => {
    if (checkTimer !== null) return
    checkTimer = clock.setTimeout(() => {
      checkTimer = null
      updates.check()
    }, DOT_UPDATES_CHECK_MS)
  }

  const board = (): DotBoard | null => {
    const status = service.status()
    if (status.state !== 'ready' || !current) return null
    return { roomId: status.roomId, jobs: current.tasks.jobs(), taskIds: current.tasks.ids() }
  }

  const confirming = (runId: string): boolean => listOpenPendingForRun(deps.db, runId).some((p) => p.kind === 'approval')

  /** What the Agents entry reads of the dot's run (which, its last event, a confirmation waiting), as last seen. */
  let runSeen = ''
  const runChanged = (): boolean => {
    const status = service.status()
    const run = status.state === 'ready' ? dotRunOf(deps.db, status.roomId) : null
    const seen = run ? `${run.id}\n${run.lastEventAt}\n${confirming(run.id)}` : ''
    if (seen === runSeen) return false
    runSeen = seen
    return true
  }

  const standing = dotStanding({
    status: () => service.status(),
    run: (roomId) => dotRunOf(deps.db, roomId),
    confirming,
    typing: () => current?.sync.isTyping ?? false,
    tasks: () => board()?.jobs ?? [],
    lastMessageAt: async () => (current ? ((await current.mirror.newest())?.createdAt ?? null) : null),
  })

  return {
    service,
    standing: {
      ...standing,
      async manualRefresh(signal) {
        const status = await service.refresh()
        if (signal.aborted || status.state !== 'ready' || !current) return
        const connection = current
        await connection.sync.poll()
        if (signal.aborted || connection.ended) return
        await connection.tasks.scan(true)
      },
      warning() {
        const status = service.status()
        return status.state === 'ready' ? status.warning : undefined
      },
    },
    board,
    taskIds: () => taskIds,
    onChange(e) {
      if (disposed || (e.kind === 'outside' && e.seenOnly)) return
      // A todos change matters only for the agent-work lines, so it reads nothing while updates are off.
      if (e.kind === 'outside' || e.kind === 'sessions' || e.kind === 'dot' || (e.kind === 'todos' && updatesOn())) checkSoon()
      if (e.kind === 'dot' || (e.kind === 'sessions' && runChanged())) standingChanged()
    },
    onSettingChanged(key) {
      if (disposed) return
      service.onSettingChanged(key)
      if (key === DOT_UPDATES_KEY) updates.check()
    },
    accountChanged: refreshNow,
    dispose() {
      disposed = true
      for (const timer of [checkTimer, lookTimer]) if (timer !== null) clock.clearTimeout(timer)
      checkTimer = null
      lookTimer = null
      updates.dispose()
      // The adapter lets go first: quitting closes no confirmation the dot still waits on.
      deps.adapter.letGo()
      service.dispose()
    },
  }
}
