import type { MessageBoxOptions } from 'electron'
import { errorMessage } from '../shared/errors'
import { plural } from '../shared/text'

/** What Chad chose when asked about quitting with background tasks still running. */
export type QuitChoice = 'quit' | 'idle' | 'hide'

/** The dialog's buttons in order, in Chad's words. */
const QUIT_OPTIONS: readonly { label: string; choice: QuitChoice }[] = [
  { label: 'Quit when idle', choice: 'idle' },
  { label: 'Hide', choice: 'hide' },
  { label: 'Quit anyway', choice: 'quit' },
]

/** The button index that answers with `choice`. */
export const quitButton = (choice: QuitChoice): number => QUIT_OPTIONS.findIndex((o) => o.choice === choice)

/** The choice a dialog response stands for; anything unknown hides, so it never stops a turn. */
export const quitChoiceAt = (response: number): QuitChoice => QUIT_OPTIONS[response]?.choice ?? 'hide'

/** The dialog for `n` running background tasks. Enter picks "Quit when idle" and Esc "Hide": neither stops one. */
export const quitDialog = (n: number): MessageBoxOptions => ({
  type: 'warning',
  message: `${plural(n, 'background task', 'background tasks')} ${n === 1 ? 'is' : 'are'} still running`,
  detail: 'Quitting now stops them. Claude and Codex sessions keep running, except a turn in a Claude terminal.',
  buttons: QUIT_OPTIONS.map((o) => o.label),
  defaultId: quitButton('idle'),
  cancelId: quitButton('hide'),
})

export interface QuitGuardDeps {
  /** How many background tasks that end with Orbit run right now. */
  activeTurns(): number
  /** Asks Chad what to do; resolves with his choice. */
  ask(activeTurns: number): Promise<QuitChoice>
  hide(): void
  quit(): void
  /**
   * What a quit that goes ahead does first, once, before teardown: stopping what ends with Orbit and letting the
   * adapters' runs go. Its synchronous part runs at once; the quit waits for the rest, except a system shutdown.
   */
  prepare(): Promise<void>
  /**
   * The quit Chad asked for no longer stands (he chose Hide, or came back to Orbit), so neither does a restart into an
   * update it was for.
   */
  quitDropped(): void
}

/**
 * Where a quit stands: none asked for or held ('open'), preparing ('lettingGo', every quit held until it is done), or
 * past it ('done', the teardown goes ahead).
 */
type QuitPhase = 'open' | 'lettingGo' | 'done'

/**
 * Holds a quit while background tasks that end with Orbit run (Tasks batches, shell commands, the turns of providers
 * whose runs end with Orbit), so Chad chooses to quit anyway, quit by itself once the last one ends, or hide and keep
 * them running. A quit that goes ahead is held once more while it is prepared (deps.prepare), then quit again for the
 * teardown. A system shutdown is never held: its quit is prepared at once and goes straight to the teardown.
 */
export class QuitGuard {
  private allowed = false
  private asking = false
  private idleQuit = false
  private phase: QuitPhase = 'open'
  /** Bumped by standDown: a dialog asked before it answers for a quit that no longer stands. */
  private generation = 0

  constructor(private readonly deps: QuitGuardDeps) {}

  /** A quit is going ahead: being prepared, or past it. */
  get quitting(): boolean {
    return this.phase !== 'open'
  }

  /** Called from `before-quit`: true when the quit is held (the caller prevents it and does nothing else). */
  holds(): boolean {
    if (this.phase !== 'open') return this.phase === 'lettingGo'
    if (this.asking) return true
    const n = this.allowed ? 0 : this.deps.activeTurns()
    if (n === 0) {
      this.prepare()
      return true
    }
    this.asking = true
    const asked = this.generation
    void this.deps
      .ask(n)
      .catch((): QuitChoice => 'hide')
      .then((choice) => {
        this.asking = false
        // Stood down while open: the answer was about the abandoned quit, so it neither quits nor arms a quit (a hide
        // still hides).
        if (asked === this.generation || choice === 'hide') this.choose(choice)
      })
    return true
  }

  /** The system is shutting down or restarting: never hold it. The quit is prepared now, without waiting for it. */
  allow(): void {
    if (this.phase === 'open') this.prepare()
    this.phase = 'done'
  }

  /** A background task ended: a pending quit-when-idle quits once none is left. */
  turnEnded(): void {
    if (this.idleQuit && this.deps.activeTurns() === 0) this.quitNow()
  }

  /**
   * Chad came back to Orbit: a pending quit-when-idle no longer stands, nor the restart into an update it was for
   * (quitDropped). Not while the quit dialog is up: Orbit becomes active again whenever Chad switches back to answer it
   * (Cmd-Tab away and back), and the quit he is answering still stands. Nor once the quit is going ahead: its runs are
   * being let go (or were), so it goes through, as the restart it was for when there is one.
   */
  activated(): void {
    if (this.asking || this.phase !== 'open') return
    this.idleQuit = false
    this.deps.quitDropped()
  }

  /**
   * The quit this guard let through, or is waiting to make once idle, will not happen after all (the update a restart
   * was for failed before its install started): the next Cmd+Q asks again, turns ending no longer quit Orbit, and a
   * dialog open now can no longer quit or arm a quit. A quit already going ahead (being prepared, or past it) has let its
   * runs go and cannot stand down: it goes through as a plain quit. That happens when the update fails while its
   * restart's quit is being prepared, or a system shutdown took the quit over.
   */
  standDown(): void {
    if (this.phase !== 'open') return
    this.allowed = false
    this.idleQuit = false
    this.generation++
  }

  private choose(choice: QuitChoice): void {
    if (choice === 'quit') return this.quitNow()
    if (choice === 'idle') {
      // The last task may have ended while the dialog was open.
      if (this.deps.activeTurns() === 0) return this.quitNow()
      this.idleQuit = true
    } else {
      this.deps.quitDropped()
    }
    this.deps.hide()
  }

  private quitNow(): void {
    this.idleQuit = false
    this.allowed = true
    this.deps.quit()
  }

  /** Prepares the quit, then quits again for the teardown, unless a system shutdown took the quit over meanwhile. */
  private prepare(): void {
    this.phase = 'lettingGo'
    void this.deps
      .prepare()
      .catch((err: unknown) => console.error(`[orbit] preparing the quit failed: ${errorMessage(err)}`))
      .then(() => {
        if (this.phase !== 'lettingGo') return
        this.phase = 'done'
        this.deps.quit()
      })
  }
}
