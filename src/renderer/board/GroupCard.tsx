import type { SessionExtensions } from '../plugins/SessionExtensions'
import { CardSignals } from '../state/signals'
import { Button, HoverTooltip, Input, Text } from '@orbit/design-system'
import { CircleMinus, Layers, Ungroup } from 'lucide-react'
import { useEffect } from 'react'
import type { CSSProperties, HTMLAttributes } from 'react'
import { GROUP_LABEL_MAX } from '../../shared/board'
import type { BoardCard } from '../../shared/board'
import { familyOpens, rowTitle } from '../../shared/outside'
import type { SessionFamily } from '../../shared/outside'
import { formatAgo } from '../../shared/status'
import type { OutsideRow } from '../../shared/types'
import { sessionMenuId } from './boardCards'
import { COLUMN_LOOK, placementLook } from './look'
import { LinkActions } from '../links/LinkActions'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import type { BoardActions } from './Board'
import styles from './Board.module.css'
import groupStyles from './groupCard.module.css'
import sideStyles from './sideSessions.module.css'
import { useSideList, type SideVisits } from './sideVisits'
import { FoldedRows, FoldToggle, FRESH_MS, unreadFill, liveTurn, SessionRow, sideCount, SideRows, TurnTimer, WaitingLine } from './SessionCard'
import { CardIcon, DoneCheck, PinButton, ReasonTag, type ApproveAction } from './status'

export interface GroupCardProps {
  /**
   * The group's card: lifted to its most pressing member, its members newest first (arrangeBoard), each keeping its row
   * while it stays in its column, except on a card in Previous work (steadyOrder).
   */
  card: Extract<BoardCard, { kind: 'group' }>
  now: number
  sideVisits?: SideVisits
  /** The group was just made: its label opens for editing, the default selected so typing replaces it. */
  naming?: boolean
  /** The label editor that opened for a new group has closed. */
  onNamed?(): void
  /** Rename, ungroup, pin, and remove a member from the group. */
  board: Pick<BoardActions, 'rename' | 'ungroup' | 'pin' | 'leave'>
  /** Opens a member's thread inside Orbit. */
  onView(row: OutsideRow): void
  onApprove?: ApproveAction
  sessionExtensions?: SessionExtensions
  /** Opens a member in the app it lives in. */
  onOpen(id: string): Promise<unknown>
  onSetDone(row: OutsideRow, done: boolean): Promise<unknown>
  /** Makes the card a drop target (useCardDrag). */
  dropProps?: HTMLAttributes<HTMLLIElement>
  dropActive?: boolean
  /** Makes a member row draggable (useCardDrag). */
  memberDrag?(row: OutsideRow): HTMLAttributes<HTMLElement>
}

/**
 * Session cards Chad grouped, as one stacked card in its most pressing member's column. Its band holds the column's
 * icon, a group mark and the label, which is a button that turns into a field to rename it. When a member needs Chad,
 * "Waiting on you in X" under it opens X's thread. Its foot reads like a session card's (why X waits, what its work
 * waits on and its age) with its actions: Pin and Ungroup. Its members follow as compact rows (expanded until folded),
 * each with its status, its title opening its thread, its age, the out-arrow to its app, its done check and Remove from
 * group; a member's "+N" unfolds its side sessions under it. A member drags out (by its own row, not its side sessions)
 * to another card or to a column's empty space. Every control is its own button: none nests.
 */
export function GroupCard({
  card,
  sideVisits,
  now,
  naming = false,
  onNamed = () => {},
  board,
  onView,
  onApprove,
  sessionExtensions,
  onOpen,
  onSetDone,
  dropProps,
  dropActive = false,
  memberDrag,
}: GroupCardProps) {
  const { group, members, waitingOn, pinned } = card
  const { label } = group
  const { run, busy, error } = useAction()
  const edit = useInlineEdit(label, (text) => void run(() => board.rename(group.id, text)), onNamed)
  const recent = card.column === 'recent'
  const compact = recent && pinned && !card.unseen
  const fill = recent && card.unseen ? unreadFill(now - card.at) : undefined
  const fresh = !card.done && !recent && now - card.at < FRESH_MS
  const className = [styles.card, compact && styles.compact, fill && styles.unread, fresh && styles.fresh, dropActive && styles.dropTarget]
    .filter(Boolean).join(' ')
  // While a member's turn runs live, the group times it in place of its age, as a session card does.
  const live = liveTurn(card, members.flatMap((m) => [{ row: m.row, placement: m.ownPlacement }, ...m.children]))
  const when = live ? null : formatAgo(new Date(card.at).toISOString(), now)

  // A group just made opens its label for Chad to type over.
  useEffect(() => {
    if (naming) edit.begin()
  }, [naming]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <li
      {...dropProps}
      className={className}
      aria-label={label}
      data-card-key={card.key}
      style={{ '--card-status': COLUMN_LOOK[card.column].color, '--unread-fill': fill } as CSSProperties}
    >
      <div className={styles.band}>
        <CardIcon onBoard column={card.column} unseen={card.unseen} background={card.background} jobs={card.jobs} />
        <GroupLabel name={label} edit={edit} busy={busy} />
      </div>
      {/* The session that needs Chad opens from here (sessionToOpen); the label above stays the rename control. */}
      {waitingOn && <WaitingLine row={waitingOn} onOpen={onView} />}
      <div className={styles.foot}>
        <ReasonTag reason={card.reason} row={waitingOn} onApprove={onApprove} />
        <Text variant="body-xs" tone="tertiary" as="span" className={styles.meta}>
          {[placementLook(card).note, when].filter(Boolean).join(' · ')}
          {live && <TurnTimer {...live} />}
        </Text>
        <div className={styles.iconActions}>
          <LinkActions kind="group" objectKey={`session:${group.id}`} />
          <PinButton title={label} pinned={pinned} disabled={busy} onToggle={() => void run(() => board.pin(card.key, !pinned))} />
          <HoverTooltip content="Ungroup" focusable={false}>
            <Button
              hierarchy="ghost"
              size="xs"
              iconOnly
              startIcon={<Ungroup />}
              aria-label={`Ungroup ${label}`}
              disabled={busy}
              onClick={() => void run(() => board.ungroup(group.id))}
            />
          </HoverTooltip>
        </div>
      </div>
      <CardSignals rows={members.flatMap((m) => [m.row, ...m.children.map((c) => c.row)])} onView={onView} />
      <FoldedRows groupKey={card.key} compact={compact} count={`${members.length} session${members.length === 1 ? '' : 's'}`} label={`Sessions in ${label}`} rows={members}>
        {() => members.map((member) => (
          <MemberRow
            key={member.row.id}
            member={member}
            sideVisits={sideVisits}
            pinned={pinned}
            now={now}
            busy={busy}
            drag={memberDrag?.(member.row)}
            onView={onView}
            sessionExtensions={sessionExtensions}
            onOpen={(id) => void run(() => onOpen(id))}
            onSetDone={(row, done) => void run(() => onSetDone(row, done))}
            onLeave={(key) => void run(() => board.leave(key))}
          />
        ))}
      </FoldedRows>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}

/**
 * A group's mark and name in a card's band. Clicking the name renames it in place (`edit`, a useInlineEdit on the name):
 * the field takes the band's width with the name selected. Home's group cards and the Tasks page's share it.
 */
export function GroupLabel({ name, edit, busy }: { name: string; edit: ReturnType<typeof useInlineEdit>; busy: boolean }) {
  return (
    <>
      <Layers size={14} aria-hidden className={groupStyles.mark} />
      {!edit.editing ? (
        <button type="button" className={`${styles.open} ${styles.bandOpen}`} aria-label={`Rename ${name}`} disabled={busy} onClick={edit.begin}>
          <Text variant="body-emphasis-sm" as="span" className={styles.titleLine} title={name}>
            {name}
          </Text>
        </button>
      ) : (
        <Input size="sm" className={groupStyles.label} aria-label="Group name" maxLength={GROUP_LABEL_MAX} onFocus={(e) => e.target.select()} {...edit.inputProps} />
      )}
    </>
  )
}
/**
 * One member of a group: a session row whose title opens what the member's card would (familyOpens), with its done
 * check and Remove from group. When it has side sessions, "+N" beside its title unfolds them under it as rows.
 */
function MemberRow({
  member,
  sideVisits,
  pinned,
  now,
  busy,
  drag,
  onView,
  sessionExtensions,
  onOpen,
  onSetDone,
  onLeave,
}: {
  member: SessionFamily
  sideVisits?: SideVisits
  /** Its group is pinned: a done member stays in Recent. */
  pinned: boolean
  now: number
  busy: boolean
  drag?: HTMLAttributes<HTMLElement>
  onView(row: OutsideRow): void
  sessionExtensions?: SessionExtensions
  onOpen(id: string): void
  onSetDone(row: OutsideRow, done: boolean): void
  onLeave(cardKey: string): void
}) {
  const { row, placement, ownPlacement, children } = member
  const line = rowTitle(row)
  const { filter, setFilter, lastId } = useSideList(sideVisits, row, children)
  const open = filter !== null
  return (
    <SessionRow
      rowProps={drag}
      label={line}
      row={row}
      placement={placement}
      ownPlacement={ownPlacement}
      opens={familyOpens(member)}
      at={new Date(member.at).toISOString()}
      now={now}
      busy={busy}
      onView={onView}
      sessionExtensions={sessionExtensions}
      onOpen={onOpen}
      badge={
        children.length > 0 && (
          <FoldToggle open={open} onToggle={() => setFilter(open ? null : 'all')} text={`+${children.length}`} aria-label={`+${sideCount(children.length)}`} title={sideCount(children.length)} />
        )
      }
      below={
        open && children.length > 0 && (
          <ul data-parent-menu={sessionMenuId(row.cardKey)} aria-label={`Side sessions of ${line}`} className={`${sideStyles.list} ${sideStyles.nested}`}>
            <SideRows rows={children} lastId={lastId} now={now} busy={busy} onView={onView} onOpen={onOpen} onSetDone={onSetDone} sessionExtensions={sessionExtensions} />
          </ul>
        )
      }
      actions={
        <>
          <DoneCheck title={line} done={ownPlacement.done} pinned={pinned} disabled={busy} onToggle={() => onSetDone(row, !ownPlacement.done)} />
          <HoverTooltip content="Remove from group" focusable={false}>
            <Button
              hierarchy="ghost"
              size="xs"
              iconOnly
              startIcon={<CircleMinus />}
              aria-label={`Remove ${line} from group`}
              disabled={busy}
              onClick={() => onLeave(row.cardKey)}
            />
          </HoverTooltip>
        </>
      }
    />
  )
}
