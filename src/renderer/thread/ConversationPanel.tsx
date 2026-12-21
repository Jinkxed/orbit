import { HoverTooltip, Text } from '@orbit/design-system'
import { ChevronRight, MessageSquare } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { StatusKind } from '../../shared/types'
import { formatAgo } from '../../shared/status'
import { StatusIcon } from '../board/status'
import sideStyles from '../board/sideSessions.module.css'
import styles from './ConversationPanel.module.css'

/** One conversation the main one started, as a panel row shows it. What a caller does not supply is absent, not empty. */
export interface PanelRow {
  id: string
  title: string
  /** The board status whose icon and color it shows. */
  look: StatusKind
  lastActivityAt: string | null
  /** What it is doing or last did, as one line; null when nothing says. */
  latestLine: string | null
  /** What kind of conversation it is, when the panel lists more than one kind: an icon, named on hover and to a screen reader. */
  mark?: { icon: ReactNode; label: string }
}

/** A group of rows under a heading; a folded one shows only its heading until opened. */
export interface PanelGroup {
  label: string
  folded: boolean
  rows: readonly PanelRow[]
}

export interface ConversationPanelProps {
  /** The panel's accessible name. */
  label: string
  /** The main conversation, pinned on top under the caller's label. */
  pinned: { label: string }
  /** The rows in the caller's groups, in order; null until first read. Empty groups are not shown. */
  groups: readonly PanelGroup[] | null
  empty: string
  /** The row open beside the panel, or null for the main conversation. */
  openId: string | null
  now: number
  onOpen(id: string | null): void
  /** Collapse control beside the parent session. */
  top?: ReactNode
}

export function ConversationPanel({ label, pinned, groups, empty, openId, now, onOpen, top }: ConversationPanelProps) {
  const shown = groups?.filter((g) => g.rows.length > 0) ?? []
  const pinnedOpen = openId === null
  return (
    <aside className={styles.panel} aria-label={label}>
      <div className={styles.header}>
        <button type="button" className={styles.chat} aria-current={pinnedOpen || undefined} onClick={() => onOpen(null)}>
          <span className={styles.chatIcon}>
            <MessageSquare size={16} aria-hidden />
          </span>
          <Text variant="body-emphasis-sm" as="span" tone="inherit" className={styles.grow}>
            {pinned.label}
          </Text>
        </button>
        {top}
      </div>
      <div className={styles.groups}>
        {shown.map((group) => (
          <Group key={group.label} group={group} openId={openId} now={now} onOpen={onOpen} />
        ))}
        {groups && shown.length === 0 && (
          <Text variant="body-sm" tone="tertiary" as="p" className={styles.empty}>
            {empty}
          </Text>
        )}
      </div>
    </aside>
  )
}

/** A small icon named on hover and to screen readers: a row's kind (PanelRow's `mark`). */
function RowMark({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <HoverTooltip content={label} inline focusable={false} role="img" aria-label={label} className={styles.mark}>
      {icon}
    </HoverTooltip>
  )
}

/** One group: its name and count, then its rows. A folded group opens on click. */
function Group({
  group,
  openId,
  now,
  onOpen,
}: Pick<ConversationPanelProps, 'openId' | 'now' | 'onOpen'> & { group: PanelGroup }) {
  // A folded group shows while it holds the open row, so the open row is always in view.
  const [opened, setOpened] = useState(!group.folded)
  const holdsOpen = group.rows.some((r) => r.id === openId)
  const open = opened || holdsOpen
  const heading = (
    <>
      <Text variant="body-emphasis-sm" as="span" tone="inherit">
        {group.label}
      </Text>
      <Text variant="body-xs" as="span" tone="tertiary">
        {group.rows.length}
      </Text>
    </>
  )
  return (
    <section className={styles.group} aria-label={group.label}>
      {group.folded ? (
        <button type="button" className={styles.heading} aria-expanded={open} onClick={() => setOpened(!opened)} disabled={holdsOpen}>
          <ChevronRight size={12} aria-hidden className={open ? sideStyles.chevronOpen : sideStyles.chevron} />
          {heading}
        </button>
      ) : (
        <div className={styles.heading}>{heading}</div>
      )}
      {open && (
        <ul className={styles.rows}>
          {group.rows.map((r) => (
            <Row key={r.id} row={r} open={r.id === openId} now={now} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </section>
  )
}

function Row({ row, open, now, onOpen }: { row: PanelRow; open: boolean } & Pick<ConversationPanelProps, 'now' | 'onOpen'>) {
  return (
    <li className={styles.thread}>
      <button type="button" className={styles.row} aria-current={open || undefined} onClick={() => onOpen(row.id)}>
        <span className={styles.rowIcon}>
          <StatusIcon status={row.look} />
        </span>
        <span className={styles.rowText}>
          <span className={styles.rowTop}>
            <Text variant="body-sm" as="span" tone="inherit" className={styles.title}>
              {row.title}
            </Text>
            {row.mark && <RowMark {...row.mark} />}
            {row.lastActivityAt && (
              <Text variant="body-xs" as="span" tone="tertiary" className={styles.age}>
                {formatAgo(row.lastActivityAt, now)}
              </Text>
            )}
          </span>
          {row.latestLine && (
            <Text variant="body-xs" as="span" tone="tertiary" className={styles.latest}>
              {row.latestLine}
            </Text>
          )}
        </span>
      </button>
    </li>
  )
}
