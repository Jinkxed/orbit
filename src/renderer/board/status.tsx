import { Button, HoverTooltip, Tag, Text, VisuallyHidden } from '@orbit/design-system'
import { Check, PanelLeftClose, PanelLeftOpen, Pin } from 'lucide-react'
import { useId } from 'react'
import type { MouseEventHandler, ReactNode, Ref } from 'react'
import { rowTitle, type BoardColumn, type Placement } from '../../shared/outside'
import type { OutsideApprovalResult } from '../../shared/outsideApproval'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import type { AnswerResult, BoardApproval, OutsideRow, StatusKind } from '../../shared/types'
import { useAnswerOnce } from '../state/useAnswerOnce'
import { COLUMN_LOOK, placementLook, STATUS_LABEL, STATUS_LOOK } from './look'
import styles from './Board.module.css'

/** A status's icon in its color; Working's spins unless the system asks for reduced motion. Decorative. */
export function StatusIcon({ status, size = 14 }: { status: StatusKind; size?: number }) {
  const { Icon, color } = STATUS_LOOK[status]
  return <Icon size={size} color={color} aria-hidden className={status === 'working' ? styles.spin : styles.statusIcon} />
}

/**
 * A status named in its color beside its icon, wherever a request in a thread states one (the board's own language).
 * Working only in background (`background` jobs) reads "Working" with the card's still hourglass, and names its jobs
 * (`jobs`, when known; else their count) on hover. A screen reader hears only their count: the hover's title is hidden
 * from it, as a description would read a loop's whole prompt aloud.
 */
export function StatusLabel({ status, label, background = 0, jobs }: { status: StatusKind; label?: string; background?: number; jobs?: string[] }) {
  const look = status === 'working' && background ? placementLook({ column: 'working', unseen: false, background, jobs }) : null
  return (
    <>
      <span
        className={styles.statusLabel}
        style={{ color: STATUS_LOOK[status].color }}
        title={look?.hint ?? undefined}
        aria-hidden={look ? true : undefined}
      >
        {look ? <look.Icon size={13} color={look.color} aria-hidden className={styles.statusIcon} /> : <StatusIcon status={status} size={13} />}
        <Text variant="body-emphasis-sm" as="span" tone="inherit">
          {label ?? STATUS_LABEL[status]}
        </Text>
      </span>
      {look && <VisuallyHidden>{look.spoken}</VisuallyHidden>}
    </>
  )
}

/** A column's icon in its color; spins (unless reduced motion) while `spin`, set when a card in it spins. Decorative. */
export function ColumnIcon({ column, spin = false }: { column: BoardColumn; spin?: boolean }) {
  const { Icon, color } = COLUMN_LOOK[column]
  return <Icon size={14} color={color} aria-hidden className={spin ? styles.spin : styles.statusIcon} />
}

/**
 * A card's or tab's icon as placementLook draws it, naming itself on hover when it has a hint; read out as "New output"
 * when unseen. An icon with a hint is hidden from screen readers, so its title (a background job's whole loop prompt)
 * is never read out as a description; the card's line and the tab's spoken state say it instead.
 */
export function CardIcon(placement: Pick<Placement, 'column' | 'unseen' | 'background' | 'jobs'> & { onBoard?: boolean }) {
  if (placement.onBoard && placement.column === 'recent') return placement.unseen ? <VisuallyHidden>New output</VisuallyHidden> : null
  const { Icon, color, spin, hint, newOutput } = placementLook(placement)
  return (
    <span title={hint ?? undefined} aria-hidden={hint ? true : undefined} className={styles.iconWrap}>
      <Icon size={14} color={color} aria-hidden className={spin ? styles.spin : styles.statusIcon} />
      {newOutput && <VisuallyHidden>New output</VisuallyHidden>}
    </span>
  )
}

export type ApproveAction = (approval: BoardApproval) => Promise<AnswerResult | OutsideApprovalResult>

/** Why the card is in Needs you, with a one-time Approve button when its request can be answered from here. */
export function ReasonTag({
  reason,
  row,
  onApprove,
  approvalOnly,
}: Pick<Placement, 'reason'> & { row?: OutsideRow | null; onApprove?: ApproveAction; approvalOnly?: boolean }) {
  if (!reason) return null
  if (reason === 'approval' && row?.approval && onApprove) {
    return <ApproveButton key={row.approval.id} approval={row.approval} title={rowTitle(row)} onApprove={onApprove} />
  }
  if (approvalOnly) return null
  return (
    <Tag color="warning" className={styles.reason}>
      {NEEDS_YOU_LABEL[reason]}
    </Tag>
  )
}

function ApproveButton({ approval, title, onApprove }: { approval: BoardApproval; title: string; onApprove: ApproveAction }) {
  const answer = useAnswerOnce<AnswerResult | OutsideApprovalResult>((result) => {
    if (result.ok) return { settled: 'Approved' }
    if (result.reason === 'not_shown') return { error: 'Review the full request in the session.' }
    return { settled: 'Request closed' }
  })
  const settled = answer.locked ? answer.status : null
  return (
    <div className={styles.approval}>
      <Button
        hierarchy="secondary"
        size="xs"
        className={styles.approveButton}
        aria-label={settled ? undefined : `Approve? ${title}`}
        disabled={answer.locked}
        onClick={() => answer.send(() => onApprove(approval))}
      >
        {settled ?? 'Approve?'}
      </Button>
      {answer.isError && <Text variant="body-xs" tone="system-destructive" role="alert">{answer.status}</Text>}
    </div>
  )
}

/** A page action's icon in the theme's accent while it can be clicked (DoneCheck's `accent`, and its neighbors). */
export const ACCENT_ICON = styles.accent

/**
 * A done toggle: by default a card's check that moves it to Previous work (a pinned card stays in Recent), lit green
 * while it is done; clicking again moves it back. The tooltip says what a click will do; the button names itself for
 * keyboard and screen-reader users. Tasks' row check passes its own icon, words and look.
 */
export function DoneCheck({
  title,
  done,
  disabled,
  onToggle,
  icon = <Check />,
  accent = false,
  pinned = false,
  tooltip = done ? (accent ? 'Reopen' : pinned ? 'Mark not done' : 'Move back to recent work') : 'Mark done',
  label = title ? `Mark ${title} done` : 'Mark done',
  className,
}: {
  /** Names what is marked in the button's label (fixed, with aria-pressed saying whether it is done). */
  title?: string
  done: boolean
  disabled?: boolean
  onToggle(): void
  icon?: ReactNode
  tooltip?: string
  label?: string
  /** A page's own done action: in the theme's accent until done (not the card's grey), its tooltip Reopen once done. */
  accent?: boolean
  /** Its card is pinned, so done leaves it in Recent: the tooltip says Mark not done, not Move back to recent work. */
  pinned?: boolean
  className?: string
}) {
  return (
    <HoverTooltip content={tooltip} focusable={false}>
      <Button
        hierarchy="ghost"
        size="xs"
        iconOnly
        startIcon={icon}
        aria-label={label}
        aria-pressed={done}
        data-done-check=""
        className={[done ? styles.marked : accent && ACCENT_ICON, className].filter(Boolean).join(' ') || undefined}
        disabled={disabled}
        onClick={onToggle}
      />
    </HoverTooltip>
  )
}

/**
 * A fold control (Previous work's, the left nav's): folds what it heads, or unfolds it. Its label is its tooltip.
 */
export function FoldButton({
  label,
  folded = false,
  buttonRef,
  className,
  onClick,
}: {
  label: string
  folded?: boolean
  buttonRef?: Ref<HTMLButtonElement>
  className?: string
  onClick: MouseEventHandler<HTMLButtonElement>
}) {
  return (
    // `className` places the wrapper, so the tooltip opens where the button sits.
    <HoverTooltip content={label} focusable={false} className={className}>
      <Button
        hierarchy="ghost"
        size="xs"
        iconOnly
        startIcon={folded ? <PanelLeftOpen /> : <PanelLeftClose />}
        aria-label={label}
        aria-expanded={!folded}
        ref={buttonRef}
        onClick={onClick}
      />
    </HoverTooltip>
  )
}

/**
 * A card's pin: pinned cards stay above viewed work and never age off the board. The pin is filled and stays lit
 * while the card is pinned; clicking again unpins it. The tooltip says what a click will do. `accent` is a page's own pin
 * (the thread's bar), in the theme's accent until pinned like its neighbors.
 */
export function PinButton({
  title,
  pinned,
  disabled,
  onToggle,
  accent = false,
}: {
  title: string
  pinned: boolean
  disabled?: boolean
  onToggle(): void
  accent?: boolean
}) {
  return (
    <HoverTooltip content={pinned ? 'Unpin' : 'Pin'} focusable={false}>
      <Button
        hierarchy="ghost"
        size="xs"
        iconOnly
        startIcon={<Pin fill={pinned ? 'currentColor' : 'none'} />}
        aria-label={`${pinned ? 'Unpin' : 'Pin'} ${title}`}
        aria-pressed={pinned}
        className={pinned ? styles.pinned : accent ? ACCENT_ICON : undefined}
        disabled={disabled}
        onClick={onToggle}
      />
    </HoverTooltip>
  )
}

/**
 * The head of a board column or a Tasks section: an icon, the name and a count over a hairline, and an optional
 * action at its right (Previous work's collapse). With onToggle it is a disclosure button (Tasks' Done this week)
 * whose name is a span, since a button holds no heading, and any action is left out. A note follows the count, as
 * quiet (a site collection's freshness).
 */
export function ColumnHead({
  icon,
  label,
  count,
  note,
  expanded,
  onToggle,
  action,
  className,
}: {
  icon: ReactNode
  /** Its name: text, or (a Sites group's) a control to rename it. */
  label: ReactNode
  count: number
  note?: string
  expanded?: boolean
  onToggle?(): void
  action?: ReactNode
  className?: string
}) {
  const body = (
    <>
      {icon}
      <Text variant="body-emphasis-sm" as={onToggle ? 'span' : 'h2'}>
        {label}
      </Text>
      <Text variant="body-sm" tone="tertiary" as="span">
        {count}
      </Text>
      {note && (
        <Text variant="body-sm" tone="tertiary" as="span">
          {note}
        </Text>
      )}
    </>
  )
  const cls = [styles.columnHead, className ?? ''].filter(Boolean).join(' ')
  // A toggling head is one button, so it takes no action of its own (a button cannot hold another).
  return onToggle ? (
    <button type="button" className={cls} aria-expanded={expanded} onClick={onToggle}>
      {body}
    </button>
  ) : (
    <div className={cls}>
      {body}
      {action && <span className={styles.headAction}>{action}</span>}
    </div>
  )
}

/**
 * A board column folded to a strip at the left: its expand icon, icon and count stacked, then its name turned to run
 * up the strip, and nothing else. The whole strip is one button that unfolds it; the column keeps its region name and
 * the button describes itself by the count.
 */
export function FoldedColumn({
  icon,
  label,
  count,
  buttonRef,
  onExpand,
}: {
  icon: ReactNode
  label: string
  count: number
  buttonRef?: Ref<HTMLButtonElement>
  onExpand: MouseEventHandler<HTMLButtonElement>
}) {
  const expand = `Expand ${label}`
  const countId = useId()
  return (
    <section aria-label={label} className={styles.strip}>
      <HoverTooltip content={expand} focusable={false}>
        <button
          type="button"
          className={styles.stripButton}
          aria-label={expand}
          aria-describedby={countId}
          aria-expanded={false}
          ref={buttonRef}
          onClick={onExpand}
        >
          <PanelLeftOpen size={14} aria-hidden />
          {icon}
          <Text variant="body-sm" tone="tertiary" as="span" id={countId}>
            {count}
          </Text>
          <Text variant="body-emphasis-sm" as="span" className={styles.stripLabel}>
            {label}
          </Text>
        </button>
      </HoverTooltip>
    </section>
  )
}
