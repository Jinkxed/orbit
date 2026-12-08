import { Circle, CircleCheck, CircleDot, Clock, History, Hourglass, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { BoardColumn, Placement } from '../../shared/outside'
import { jobNames } from '../../shared/jobs'
import { plural } from '../../shared/text'
import type { StatusKind } from '../../shared/types'

/** A status in words, wherever one is stated beside its icon. */
export const STATUS_LABEL: Record<StatusKind, string> = {
  ready: 'Ready',
  working: 'Working',
  needs_you: 'Needs you',
  ready_to_review: 'Ready to review',
  done: 'Done',
}

/**
 * The board's columns in the agreed order (2026-11-30): oldest work on the left, what needs Chad on the right. Each
 * has a shape and a color (theme.css --status-*): Previous a history clock in slate, Recent a clock in green, Working
 * the spinning arc in blue, Needs you the triangle in amber.
 */
export const BOARD_COLUMNS: { column: BoardColumn; label: string; Icon: LucideIcon; color: string }[] = [
  { column: 'previous', label: 'Previous work', Icon: History, color: 'var(--status-previous)' },
  { column: 'recent', label: 'Recent · Idle', Icon: Clock, color: 'var(--status-recent)' },
  { column: 'working', label: 'Working', Icon: LoaderCircle, color: 'var(--status-working)' },
  { column: 'needs_you', label: 'Needs you', Icon: TriangleAlert, color: 'var(--status-needs-you)' },
]

export const COLUMN_LOOK = Object.fromEntries(BOARD_COLUMNS.map((c) => [c.column, c])) as Record<BoardColumn, (typeof BOARD_COLUMNS)[number]>

/** How a placed card or tab shows its state: see placementLook. */
export interface PlacementLook {
  Icon: LucideIcon
  color: string
  /** Working's arc turns (unless the system asks for reduced motion). */
  spin: boolean
  /** What the icon says on hover; null when the words beside it already say it. */
  hint: string | null
  /** A word for the card's line where no live turn's timer says it (Working in background); else null. */
  note: string | null
  /** The state as a tab reads it out after its title; null when CardIcon's own "New output" or nothing says it. */
  spoken: string | null
  /** Output Chad has not looked at: a filled dot, read out as "New output". */
  newOutput: boolean
}

/**
 * A placement's look, in its column's color: Working's spinning arc and Needs you's triangle; on Recent and Previous
 * work a filled dot while it holds output Chad has not looked at, a ring once he has. Working only in background is a
 * still hourglass (nothing is being said in the session itself) that names its jobs on hover. The card's line says only
 * "Working", and a tab reads out only the jobs' count: job names are long (a loop's whole prompt) and would take over the
 * card or the screen reader (Chad, 2026-12-04).
 */
export function placementLook({ column, unseen, background, jobs }: Pick<Placement, 'column' | 'unseen' | 'background' | 'jobs'>): PlacementLook {
  const { Icon, color, label } = COLUMN_LOOK[column]
  const none = { hint: null, note: null, spoken: null, newOutput: false }
  if (column === 'working' && background) {
    const count = Math.max(background, jobs?.length ?? 0)
    const spoken = `Working in background: ${plural(count, 'job', 'jobs')}`
    const named = jobNames(count, jobs)
    return { ...none, Icon: Hourglass, color, spin: false, hint: named ? `Working in background: ${named}` : spoken, note: label, spoken }
  }
  if (column === 'working' || column === 'needs_you') return { ...none, Icon, color, spin: column === 'working', spoken: label }
  return { ...none, Icon: unseen ? CircleDot : Circle, color, spin: false, newOutput: unseen }
}

/**
 * Each status's shape and color. The shape carries the meaning (WCAG 1.4.1: never color alone), so it reads for
 * color-blind eyes and at a glance; the color (theme.css --status-*) backs it up. Hues were picked to stay apart under
 * deuteranopia and protanopia: blue and amber for the two states that ask for attention, green for new output, slate
 * for the quiet ones. Only Working moves.
 */
export const STATUS_LOOK: Record<StatusKind, { Icon: LucideIcon; color: string }> = {
  working: { Icon: LoaderCircle, color: 'var(--status-working)' },
  needs_you: { Icon: TriangleAlert, color: 'var(--status-needs-you)' },
  ready_to_review: { Icon: CircleDot, color: 'var(--status-ready-to-review)' },
  ready: { Icon: Circle, color: 'var(--status-ready)' },
  done: { Icon: CircleCheck, color: 'var(--status-done)' },
}

