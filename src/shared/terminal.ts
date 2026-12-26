/**
 * A session's terminal panel: a shared Claude attachment (`attach`), a shell, or the agent. `agent` runs the session's provider in its
 * own interactive TUI on the same session Orbit drives (Codex shares the session live; Claude and Gemini take it over
 * while it runs); `shell` is Chad's login shell in the session's folder. What a terminal shows is never logged or kept:
 * it lives in memory while the terminal runs.
 */
import { sessionKey, type SessionRef } from './thread'
import type { CliProvider } from './types'

/**
 * A session's terminal key: its run's (`run:<id>`) when it has one, else the session's own key. A run's key stays the
 * same as the run gets its provider session (and an outside row), so its terminals never move.
 */
export const terminalKey = (runId: string | null, ref: SessionRef): string => (runId ? sessionKey({ type: 'run', id: runId }) : sessionKey(ref))

/** The run a terminal key names (terminalKey), or null for a session's own key. */
export const runOfTerminalKey = (key: string): string | null => (key.startsWith('run:') ? key.slice('run:'.length) : null)

/** How long after input to a terminal it is read again (what a shell runs, an agent's session record): long enough for a typed command or prompt to start. */
export const TERMINAL_CONFIRM_MS = 250

/** The longest wait between record reads for a prompt an agent's TUI took that its record does not show yet. */
export const TERMINAL_RECHECK_MAX_MS = 5_000

/**
 * How long after a prompt an agent's TUI took its record may go without the turn it started before Orbit takes it for
 * an Enter that started none (an empty line, a local command): well past a prompt hook's delay on a slow Mac.
 */
export const TERMINAL_PROMPT_WAIT_MS = 30_000

// An attachment never resumes a session or takes over its lifecycle, even if the holder exits during the open.
export type TerminalKind = 'agent' | 'shell' | 'attach'

export const isTerminalKind = (v: unknown): v is TerminalKind => v === 'agent' || v === 'shell' || v === 'attach'

/** One terminal as the panel shows it. */
export interface TerminalInfo {
  id: string
  /** The session it belongs to (main's shellKey for the session). */
  key: string
  kind: TerminalKind
  running: boolean
  /** How it ended once it did: its exit code, or the signal that ended it; null while it runs. */
  exitCode: number | null
  signal: number | null
  /** Why it could not start or why it stopped early, else null. */
  error: string | null
  /** Chad ended it (or Orbit did, for him): how its program then exited says nothing. */
  closed: boolean
  /** A program other than the one it started runs in its foreground (a shell's `vim`), or it is an agent's TUI. */
  busy: boolean
}

/** Smallest and largest sizes a terminal accepts, in character cells. */
const TERMINAL_MIN_COLS = 2
const TERMINAL_MIN_ROWS = 1
const TERMINAL_MAX_COLS = 1000
const TERMINAL_MAX_ROWS = 500

/** A size in character cells, checked: whole numbers within the bounds above. */
export function checkTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const ok = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
  if (!ok(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) || !ok(rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS)) throw new Error('Invalid terminal size')
  return { cols, rows }
}

/** The channel a terminal's output reaches the windows on: (id, data). */
export const TERMINAL_DATA_CHANNEL = 'orbit:terminal:data'

/** The channel a terminal's native context menu sends actions back on: (id, action). */
export const TERMINAL_ACTION_CHANNEL = 'orbit:terminal:action'

/** The most selected text a terminal's Copy action writes over IPC, in UTF-16 code units. */
export const TERMINAL_COPY_MAX = 16 * 1024 * 1024

export type TerminalMenuAction =
  | { kind: 'copy'; token: string }
  | { kind: 'paste'; text: string }
  | { kind: 'selectAll' }

/** The most input one write may carry (a large paste), in UTF-16 code units. */
export const TERMINAL_INPUT_MAX = 1024 * 1024

/** What each agent CLI's TUI is called in the panel. */
export const AGENT_TERMINAL_TITLE: Record<CliProvider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', copilot: 'Copilot' }

/** Why an agent terminal cannot open now. */
export const TERMINAL_NOT_STARTED = 'This session has not started yet, so there is nothing to open in a terminal'
export const TERMINAL_BUSY = 'Orbit is working in this session. Open it in the terminal once the turn ends'
export const TERMINAL_ALREADY_HOLDS = "This session is already open in Orbit's terminal"
export const TERMINAL_NO_AGENT = 'This session can open only a shell here'
/** Why a session that does not run on this Mac (the ChatGPT dot) has no terminal of either kind. */
export const TERMINAL_NOT_LOCAL = 'This session does not run on this Mac, so it has no terminal'
export const TERMINAL_JOBS = "This session's background jobs are still running. Open it in the terminal once they finish"
export const TERMINAL_CHILD_STUCK = "Orbit's own process for this session did not stop, so the terminal did not open. Try again"
export const TERMINAL_STILL_ENDING = 'The last turn in this session is still ending. Open it in the terminal in a moment'
export const TERMINAL_CODEX_APP = 'The Codex app has this thread open. Open it here once the app lets it go'
/** Why an agent terminal's start ended: Chad cancelled it while it was starting. */
export const TERMINAL_CANCELLED = 'Cancelled before it started'
/** Why a message cannot go to a session Orbit's terminal holds. */
export const TERMINAL_HOLDS = "This session is open in Orbit's terminal. Type there, or close the terminal to continue here"

/** Typed or pasted input in pieces main takes (TERMINAL_INPUT_MAX), in order, never splitting a character's surrogate pair. */
export function inputPieces(data: string): string[] {
  const pieces: string[] = []
  for (let at = 0; at < data.length; ) {
    let end = Math.min(at + TERMINAL_INPUT_MAX, data.length)
    if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--
    pieces.push(data.slice(at, end))
    at = end
  }
  return pieces
}

/**
 * What xterm sends back on its own when output queries it: cursor position (CSI r;c R), device attributes (CSI ? or >
 * … c), status (CSI 0 n), mode reports (CSI ? … $ y), and color or other OSC reports.
 */
const TERMINAL_REPLIES = /\x1b\[\d+;\d+R|\x1b\[[?>]?[\d;]*c|\x1b\[0n|\x1b\[\??[\d;]*\$y|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)/g

/** Input without xterm's own replies to queries (TERMINAL_REPLIES): what was typed or pasted. */
export const withoutReplies = (data: string): string => data.replace(TERMINAL_REPLIES, '')
