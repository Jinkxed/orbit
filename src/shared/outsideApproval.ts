import type { Provider } from './types'

/**
 * How long the Codex forwarder waits for Orbit's answer before it hands the request back to the Codex app. Codex runs
 * its PermissionRequest hook before it shows its own prompt, so this is how long the app's prompt is held back.
 */
export const CODEX_APPROVAL_WAIT_S = 30

/**
 * How long the Claude forwarder waits for Orbit's answer. Claude shows its own prompt while the hook runs (whichever
 * answers first applies), so a long wait holds nothing back; 30 minutes covers answering from Orbit after stepping
 * away, and bounds how long a forgotten prompt keeps a box (and one small process) open.
 */
export const CLAUDE_APPROVAL_WAIT_S = 1800

/** The hook's own timeout is a little longer than the forwarder's wait, so the forwarder always exits on its own first. */
export const HOOK_TIMEOUT_MARGIN_S = 10

/** Every answer to an outside approval: allow this once, allow and keep allowing (Claude only), or deny. */
export const OUTSIDE_APPROVAL_ANSWERS = ['allow', 'always', 'deny'] as const
export type OutsideApprovalAnswer = (typeof OUTSIDE_APPROVAL_ANSWERS)[number]
export const isOutsideApprovalAnswer = (v: unknown): v is OutsideApprovalAnswer => (OUTSIDE_APPROVAL_ANSWERS as readonly unknown[]).includes(v)

/**
 * A tool approval a session Orbit does not drive is waiting on (a Claude desktop or terminal session, a Codex thread
 * the Codex app holds), as the thread view shows it. Every text field is untrusted and shown exactly as it would run,
 * with invisible characters written out; it is rendered as text only.
 */
export interface OutsideApproval {
  id: string
  provider: Provider
  /** The provider's session id (Claude) or thread id (Codex). */
  sessionId: string
  /** The tool, for example "Bash" or "apply_patch". */
  tool: string
  /**
   * What it would do: its command, paths or URL, then every other argument as JSON. Each part is shown whole up to a
   * preview length; `cut` says when any part is longer.
   */
  details: string[]
  /** Why, as the agent described it (its description argument, previewed like details); null when it gave none. */
  reason: string | null
  /** The working folder, home-relative; null when unknown. */
  cwd: string | null
  /**
   * What Always allow would grant, in words, exactly and in full (Claude only); null when it is not offered: Orbit
   * offers it only when every suggested grant reads exactly as applied, none is for every project, and no folder grant
   * is / or home.
   */
  always: string | null
  sessionOnly?: boolean
  /** What the preview leaves out ("Input truncated, 1,204 more characters"); null when the whole input shows. */
  cut: string | null
  /**
   * Whether Show full input can fetch the whole input (every part and the reason) when the preview cuts it; false when
   * nothing is cut, or when it is too long to show (then Orbit can only deny: allow it in the app).
   */
  expandable: boolean
  /** ISO time the request reached Orbit, and when Orbit stops waiting on it (the box goes then). */
  at: string
  expiresAt: string
}

/**
 * What answering did: sent; the request was no longer waiting (answered in the app, timed out, gone); or an allow
 * was refused because Chad had not seen the whole input ('not_shown').
 */
export type OutsideApprovalResult = { ok: true } | { ok: false; reason: 'gone' | 'not_shown' }

/** Whether an allow may be sent: the whole input is on screen (nothing cut, or Chad opened the full input, which shows). */
export const allowShown = (a: Pick<OutsideApproval, 'cut' | 'expandable'>, sawFull: boolean): boolean => a.cut === null || (sawFull && a.expandable)
