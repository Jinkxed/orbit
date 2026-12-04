import {
  BookOpen,
  Briefcase,
  Calendar,
  ChartLine,
  Circle,
  CircleCheck,
  CircleDot,
  Clock,
  Code,
  Compass,
  Database,
  FileText,
  Flag,
  Folder,
  Globe,
  Heart,
  History,
  Hourglass,
  Layers,
  Lightbulb,
  LoaderCircle,
  Mail,
  MessageSquare,
  Package,
  PenTool,
  Rocket,
  Shield,
  Star,
  Target,
  TriangleAlert,
  Users,
  Wrench,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { BoardColumn, Placement } from '../../shared/outside'
import { jobNames } from '../../shared/jobs'
import { plural } from '../../shared/text'
import type { GoalStatus } from '../../shared/types'

/** The fixed icon set a goal picks from; the key is what the goal stores. */
export const GOAL_ICONS: { key: string; label: string; Icon: LucideIcon }[] = [
  { key: 'target', label: 'Target', Icon: Target },
  { key: 'rocket', label: 'Rocket', Icon: Rocket },
  { key: 'briefcase', label: 'Briefcase', Icon: Briefcase },
  { key: 'file-text', label: 'Document', Icon: FileText },
  { key: 'code', label: 'Code', Icon: Code },
  { key: 'database', label: 'Database', Icon: Database },
  { key: 'chart-line', label: 'Chart', Icon: ChartLine },
  { key: 'mail', label: 'Mail', Icon: Mail },
  { key: 'calendar', label: 'Calendar', Icon: Calendar },
  { key: 'users', label: 'People', Icon: Users },
  { key: 'lightbulb', label: 'Idea', Icon: Lightbulb },
  { key: 'wrench', label: 'Wrench', Icon: Wrench },
  { key: 'shield', label: 'Shield', Icon: Shield },
  { key: 'globe', label: 'Globe', Icon: Globe },
  { key: 'book-open', label: 'Book', Icon: BookOpen },
  { key: 'folder', label: 'Folder', Icon: Folder },
  { key: 'flag', label: 'Flag', Icon: Flag },
  { key: 'star', label: 'Star', Icon: Star },
  { key: 'heart', label: 'Heart', Icon: Heart },
  { key: 'compass', label: 'Compass', Icon: Compass },
  { key: 'package', label: 'Package', Icon: Package },
  { key: 'layers', label: 'Layers', Icon: Layers },
  { key: 'pen-tool', label: 'Pen', Icon: PenTool },
  { key: 'message-square', label: 'Message', Icon: MessageSquare },
]

/** Eight design-system data colors; the token name is what the goal stores. */
export const GOAL_COLORS: { token: string; label: string }[] = [
  { token: 'fg-data-blue', label: 'Blue' },
  { token: 'fg-data-sky', label: 'Sky' },
  { token: 'fg-data-emerald', label: 'Emerald' },
  { token: 'fg-data-amber', label: 'Amber' },
  { token: 'fg-data-orange', label: 'Orange' },
  { token: 'fg-data-red', label: 'Red' },
  { token: 'fg-data-lilac', label: 'Lilac' },
  { token: 'fg-data-pink', label: 'Pink' },
]

export const DEFAULT_ICON = 'target'
export const DEFAULT_COLOR = 'fg-data-blue'

/** A stored color as a CSS value. Anything outside the palette falls back to the secondary foreground. */
export function colorValue(token: string): string {
  return GOAL_COLORS.some((c) => c.token === token) ? `var(--${token})` : 'var(--fg-secondary)'
}

/** The goal's icon in its color, decorative (the title beside it names the goal). */
export function GoalGlyph({ icon, color, size = 16 }: { icon: string; color: string; size?: number }) {
  const { Icon } = GOAL_ICONS.find((i) => i.key === icon) ?? GOAL_ICONS[0]!
  return <Icon size={size} color={colorValue(color)} strokeWidth={2} aria-hidden focusable={false} />
}

/** A goal's status in words, wherever a goal states one (its header, its tab). */
export const STATUS_LABEL: Record<GoalStatus, string> = {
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

/**
 * What a card working in background says on hover and to screen readers, for `count` jobs named `names` as far as
 * known: those names (jobNames) when known, else their count.
 */
const backgroundHint = (count: number, names?: readonly string[]): string =>
  `Working in background: ${jobNames(count, names) ?? plural(count, 'job', 'jobs')}`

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
 * "Working": job names are long (a loop's whole prompt) and would take over the card (Chad, 2026-12-04).
 */
export function placementLook({ column, unseen, background, jobs }: Pick<Placement, 'column' | 'unseen' | 'background' | 'jobs'>): PlacementLook {
  const { Icon, color, label } = COLUMN_LOOK[column]
  const none = { hint: null, note: null, spoken: null, newOutput: false }
  if (column === 'working' && background) {
    const text = backgroundHint(background, jobs)
    return { ...none, Icon: Hourglass, color, spin: false, hint: text, note: label, spoken: text }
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
export const STATUS_LOOK: Record<GoalStatus, { Icon: LucideIcon; color: string }> = {
  working: { Icon: LoaderCircle, color: 'var(--status-working)' },
  needs_you: { Icon: TriangleAlert, color: 'var(--status-needs-you)' },
  ready_to_review: { Icon: CircleDot, color: 'var(--status-ready-to-review)' },
  ready: { Icon: Circle, color: 'var(--status-ready)' },
  done: { Icon: CircleCheck, color: 'var(--status-done)' },
}

