import type { MessageBoxOptions } from 'electron'
import { plural } from '../shared/text'

/** What Chad chose when asked about quitting with turns still running. */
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

/** The dialog for `n` running turns. Enter picks "Quit when idle" and Esc "Hide", so neither key stops a turn. */
export const quitDialog = (n: number): MessageBoxOptions => ({
  type: 'warning',
  message: `${plural(n, 'turn', 'turns')} ${n === 1 ? 'is' : 'are'} still running`,
  detail: 'Quitting now stops them. Orbit can quit by itself once they finish, or hide and keep them running.',
  buttons: QUIT_OPTIONS.map((o) => o.label),
  defaultId: quitButton('idle'),
  cancelId: quitButton('hide'),
})

export interface QuitGuardDeps {
  /** How many turns Orbit itself drives right now. */
  activeTurns(): number
  /** Asks Chad what to do; resolves with his choice. */
  ask(activeTurns: number): Promise<QuitChoice>
  hide(): void
  quit(): void
  /**
   * The quit Chad asked for no longer stands (he chose Hide, or came back to Orbit), so neither does a restart into an
   * update it was for.
   */
  quitDropped(): void
}

/**
 * Holds a quit while Orbit's own turns run: quitting kills the CLI children, so Chad chooses to quit anyway, quit by
 * itself once the last turn ends, or hide and keep them running. A system shutdown and a quit Chad already confirmed
 * pass straight through.
 */
export class QuitGuard {
  private allowed = false
  private asking = false
  private idleQuit = false
  /** Bumped by standDown: a dialog asked before it answers for a quit that no longer stands. */
  private generation = 0

  constructor(private readonly deps: QuitGuardDeps) {}

  /** Called from `before-quit`: true when the quit is held (the caller prevents it and does nothing else). */
  holds(): boolean {
    if (this.allowed) return false
    if (this.asking) return true
    const n = this.deps.activeTurns()
    if (n === 0) return false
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

  /** The system is shutting down or restarting: never hold it. */
  allow(): void {
    this.allowed = true
  }

  /** A turn ended: a pending quit-when-idle quits once none is left. */
  turnEnded(): void {
    if (this.idleQuit && this.deps.activeTurns() === 0) this.quitNow()
  }

  /**
   * Chad came back to Orbit: a pending quit-when-idle no longer stands, nor the restart into an update it was for
   * (quitDropped). Not while the quit dialog is up: Orbit becomes active again whenever Chad switches back to answer it
   * (Cmd-Tab away and back), and the quit he is answering still stands.
   */
  activated(): void {
    if (this.asking) return
    this.idleQuit = false
    this.deps.quitDropped()
  }

  /**
   * The quit this guard let through, or is waiting to make once idle, will not happen after all (the restart into an
   * update it was for failed): the next Cmd+Q asks again, turns ending no longer quit Orbit, and a dialog open now can
   * no longer quit or arm a quit.
   */
  standDown(): void {
    this.allowed = false
    this.idleQuit = false
    this.generation++
  }

  private choose(choice: QuitChoice): void {
    if (choice === 'quit') return this.quitNow()
    if (choice === 'idle') {
      // A turn may have ended while the dialog was open.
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
}
