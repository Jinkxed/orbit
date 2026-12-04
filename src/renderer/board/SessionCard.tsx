import { Button, HoverTooltip, Input, Text, useDropdown, VisuallyHidden } from '@orbit/design-system'
import { ArrowUpRight, ChevronRight, FolderPlus } from 'lucide-react'
import { Fragment, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode } from 'react'
import { addCosts, formatUsd } from '../../shared/cost'
import type { SessionCost } from '../../shared/cost'
import { activityAt, familyOpens, isLive, rowTitle } from '../../shared/outside'
import { formatElapsed } from '../../shared/jobs'
import { formatAgo } from '../../shared/status'
import { SESSION_TITLE_MAX } from '../../shared/thread'
import type { BoardColumn, Placement, SessionFamily } from '../../shared/outside'
import type { Goal, NeedsYouReason, OutsideRow, SessionStep } from '../../shared/types'
import { PROVIDER_LABEL } from '../composer/send'
import dialogStyles from '../dialog.module.css'
import { MenuList, openGoalItems } from '../MenuList'
import type { MenuItem } from '../MenuList'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './Board.module.css'
import groupStyles from './groupCard.module.css'
import sideStyles from './sideSessions.module.css'
import { HOST, HostBadge, WorktreeBadge } from './brands'
import { folderName } from './folders'
import { COLUMN_LOOK, placementLook } from '../goal/look'
import { CardIcon, DoneCheck, PinButton, ReasonTag } from './status'
import { GitChip } from './GitChip'
import { TicketChip } from './TicketChip'
import { useSecond } from '../state/useNow'
import { stepLine } from '../thread/toolViews'

/** The parts as one run of text, a middle dot between each, empty parts left out. */
function dotted(parts: ReactNode[]): ReactNode {
  return parts.filter(Boolean).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </Fragment>
  ))
}

/**
 * The lines a card's host tooltip adds under "Hosted by ...": what the card's work (`own`, and its `sides` sessions')
 * would cost at API list prices ("$4.12 at API prices", "so far" after it while any of their costs is partial: not
 * read through, or not read yet; then ", side sessions included" when a side session added dollars or an unpriced
 * model), then the models left out of that sum for want of a price. When nothing was priced at all, one line names the
 * models instead. None when nothing was priced and no model is unpriced, so far or not. A session with no cost has no
 * record to read (main's rowCost) and adds nothing.
 */
export function costLines(own: SessionCost | undefined, sides: readonly (SessionCost | undefined)[]): string[] {
  const cost = addCosts([own, ...sides])
  if (!cost) return []
  const models = cost.unpriced.join(', ')
  if (cost.usd === 0) return models ? [`Cost not known for ${models}`] : []
  const sidesAdd = sides.some((s) => s && (s.usd > 0 || s.unpriced.length > 0))
  const total = `${formatUsd(cost.usd)} at API prices${cost.partial ? ' so far' : ''}${sidesAdd ? ', side sessions included' : ''}`
  return models ? [total, `Not counted, no price yet: ${models}`] : [total]
}

/** A card active this recently shows its title on a band of its column's color. */
export const FRESH_MS = 60 * 60_000

/** How long ago a session was active, or "last seen working …" while its last turn has gone quiet. */
export const ageText = (at: string, now: number, lastSeenWorking: boolean): string =>
  lastSeenWorking ? `last seen working ${formatAgo(at, now).toLowerCase()}` : formatAgo(at, now)

/** A live turn on a card: whose it is (for its step's words) and its step, with when the turn began when known. */
export interface LiveTurn {
  provider: OutsideRow['provider']
  step: SessionStep
}

/**
 * What a live card (isLive) times in place of its age: the first turn among its rows (its own, then its side
 * sessions') that is live too and known to have begun or says something (stepLine). Null when the card is not live or
 * none of them is: the card shows its age then.
 */
export function liveTurn(
  card: Pick<Placement, 'column' | 'lastSeenWorking' | 'background'>,
  rows: readonly { row: OutsideRow; placement: Pick<Placement, 'column' | 'lastSeenWorking' | 'background'> }[],
): LiveTurn | null {
  if (!isLive(card)) return null
  const live = rows.find(({ row, placement }) => isLive(placement) && (row.step?.startedAt || stepLine(row.provider, row.step)))
  return live ? { provider: live.row.provider, step: live.row.step! } : null
}

/**
 * A live card's turn as "Working 1m 12s", counted from when it began ("Working" alone when its start is unknown). Its
 * latest step shows on hover, and is read out after it to screen readers.
 */
export function TurnTimer({ provider, step }: LiveTurn) {
  const text = (
    <>
      Working
      {step.startedAt && <TurnTime startedAt={step.startedAt} />}
    </>
  )
  // Short, as the card's step line was: a file by its name, not its path.
  const line = stepLine(provider, step, true)?.line
  if (!line) return text
  return (
    <HoverTooltip content={line} inline focusable={false}>
      {text}
      <VisuallyHidden>{`, ${line}`}</VisuallyHidden>
    </HoverTooltip>
  )
}

/** A running turn's time after "Working", moving on every second (useSecond): only a timer with a start ticks. */
function TurnTime({ startedAt }: { startedAt: string }) {
  const time = formatElapsed(startedAt, useSecond(), { seconds: true })
  return time && ` ${time}`
}

export interface SessionCardProps {
  row: OutsideRow
  /** Its side sessions on the board (sessions it started), newest first; they have no cards of their own. */
  sideSessions?: SessionFamily['children']
  /** The side session that put this card in Needs you, named under the title, and the one its body opens; null when none did. */
  waitingOn?: OutsideRow | null
  /** When the card's work was last active (ISO): its own activity or a side session's, whichever is newer. */
  activeAt?: string
  goals: Goal[]
  column: BoardColumn
  /** In Needs you: why it waits (its own reason, or the waiting side session's), shown as a chip on its foot. */
  reason?: NeedsYouReason
  lastSeenWorking: boolean
  /** Where the session itself sits, its side sessions aside; the card's own placement when absent. */
  ownPlacement?: Pick<Placement, 'column' | 'lastSeenWorking' | 'background'>
  /** Its turn ended while this many background jobs (its own and its side sessions') still run; 0 when not. */
  background: number
  /** Those jobs' names, as far as known: the card's line and its icon's hover name them. */
  jobs?: string[]
  /** It finished after Chad last looked at it. */
  unseen: boolean
  /** Chad marked it done (it sits in Previous work until it is active again). */
  done: boolean
  now: number
  /** Opens its thread inside Orbit. */
  onView(row: OutsideRow): void
  /** Files the session under an existing goal. */
  onFile(row: OutsideRow, goalId: string): Promise<unknown>
  /** Asks for a new goal to file the session under. */
  onNewGoal(row: OutsideRow): void
  /** Opens it in the app it lives in (when it has one). */
  onOpen(id: string): Promise<unknown>
  /** Marks it done, or not done. */
  onSetDone(row: OutsideRow, done: boolean): Promise<unknown>
  /** Renames the session; without it the card's menu has no Rename. */
  onRename?(row: OutsideRow, title: string): Promise<unknown>
  /** Chad pinned it: it sits first in its column. */
  pinned?: boolean
  /** Pins or unpins it by its card key. */
  onPin?(cardKey: string, pinned: boolean): Promise<unknown>
  /** Makes it draggable and a drop target (useCardDrag). */
  dragProps?: HTMLAttributes<HTMLLIElement>
  /** A dragged card held over it would be taken. */
  dropActive?: boolean
}

/**
 * A session Orbit tracks without a goal (started in a terminal, Claude desktop or the Codex app, or a goal-less run
 * Orbit drives), in its live column. Its column shows as an icon and color, new output as a filled dot, its recency as
 * a band on its title while fresh, and in Needs you why it waits as a chip on its foot; where it is hosted is the
 * Anthropic or OpenAI mark at the title bar's right, whose tooltip also gives what the card's work would cost at API
 * prices (costLines) once its record's usage is read. The card body opens its thread in Orbit, or the side session's
 * when one waits on Chad; the out-arrow beside it opens it in its own app. The actions are icons (Pin, Add to goal,
 * Mark done) that name themselves on hover and to screen readers. Every control is its own button: none nests. Rename,
 * in the Add to goal menu, turns the title into a field (Enter or leaving it saves, Escape cancels). The card drags
 * onto another session card to group the two, or onto a group card to join it.
 */
export function SessionCard({
  row,
  sideSessions = [],
  waitingOn = null,
  activeAt,
  goals,
  column,
  reason,
  lastSeenWorking,
  background,
  ownPlacement = { column, lastSeenWorking, background },
  jobs,
  unseen,
  done,
  now,
  onView,
  onFile,
  onNewGoal,
  onOpen,
  onSetDone,
  onRename,
  pinned = false,
  onPin = async () => {},
  dragProps,
  dropActive = false,
}: SessionCardProps) {
  const { run, busy, error } = useAction()
  const line = rowTitle(row)
  const edit = useInlineEdit(line, (title) => void run(() => onRename!(row, title)))
  const opens = familyOpens({ row, waitingOn })
  const at = activeAt ?? activityAt(row)
  // A session Chad is done with is never highlighted as fresh, however recent.
  const fresh = !done && now - Date.parse(at) < FRESH_MS
  // While its turn runs live, the card times it (its own, else a working side session's) in place of its age.
  const live = liveTurn({ column, lastSeenWorking, background }, [{ row, placement: ownPlacement }, ...sideSessions])
  const when = live ? null : ageText(at, now, lastSeenWorking)
  const status = [placementLook({ column, unseen, background, jobs }).note, when].filter(Boolean).join(' · ')
  const className = [styles.card, fresh ? styles.fresh : '', dropActive ? styles.dropTarget : ''].filter(Boolean).join(' ')
  const app = row.opensIn ? PROVIDER_LABEL[row.opensIn] : null
  // The card's cost is its own and its side sessions' together.
  const costs = costLines(row.cost, sideSessions.map((s) => s.row.cost))

  return (
    // While its title is a field the card does not drag, so a drag inside the field selects text.
    <li
      {...dragProps}
      draggable={dragProps?.draggable && !edit.editing}
      className={className}
      aria-label={line}
      style={{ '--card-status': COLUMN_LOOK[column].color } as CSSProperties}
    >
      <div className={styles.band}>
        {/* The status icon and ticket chip sit outside the title's button: the chip is a button of its own. */}
        <CardIcon column={column} unseen={unseen} background={background} jobs={jobs} />
        <TicketChip tickets={row.tickets} />
        {!edit.editing ? (
          <button
            type="button"
            className={`${styles.open} ${styles.bandOpen}`}
            aria-label={`Open ${rowTitle(opens)}`}
            onClick={() => onView(opens)}
          >
            <Text variant="body-emphasis-sm" as="span" className={styles.titleLine} title={line}>
              {line}
            </Text>
          </button>
        ) : (
          <Input
            size="sm"
            className={groupStyles.label}
            aria-label="Session name"
            maxLength={SESSION_TITLE_MAX}
            onFocus={(e) => e.target.select()}
            {...edit.inputProps}
          />
        )}
        <span className={styles.host}>
          {row.worktree && <WorktreeBadge worktree={row.worktree} />}
          <HoverTooltip
            content={[`Hosted by ${HOST[row.provider]}`, ...costs].map((text) => (
              <div key={text}>{text}</div>
            ))}
            focusable={false}
            data-host={row.provider}
          >
            <HostBadge provider={row.provider} />
            {costs.length > 0 && <VisuallyHidden>{`, ${costs.join(', ')}`}</VisuallyHidden>}
          </HoverTooltip>
        </span>
        {app && (
          <HoverTooltip content={`Open in ${app}`} focusable={false} className={styles.outWrap}>
            <Button
              hierarchy="ghost"
              size="xs"
              iconOnly
              startIcon={<ArrowUpRight />}
              aria-label={`Open ${line} in ${app}`}
              disabled={busy}
              onClick={() => void run(() => onOpen(row.id))}
            />
          </HoverTooltip>
        )}
      </div>
      {waitingOn && <WaitingLine row={waitingOn} onOpen={onView} />}
      <div className={styles.foot}>
        <ReasonTag reason={reason} />
        {/* One run of text that wraps at spaces: the folder (its full path on hover), the git chip inline, the status. */}
        <Text variant="body-xs" tone="tertiary" as="span" className={styles.meta}>
          <VisuallyHidden>{PROVIDER_LABEL[row.provider]}</VisuallyHidden>
          {dotted([
            row.folder && <span title={row.folder}>{folderName(row.folder)}</span>,
            row.git && <GitChip git={row.git} density="card" />,
            status,
            live && <TurnTimer {...live} />,
          ])}
        </Text>
        <div className={styles.iconActions}>
          <PinButton title={line} pinned={pinned} disabled={busy} onToggle={() => void run(() => onPin(row.cardKey, !pinned))} />
          <AddToGoal
            title={line}
            goals={goals}
            disabled={busy}
            onPick={(goalId) => void run(() => onFile(row, goalId))}
            onNewGoal={() => onNewGoal(row)}
            onRename={onRename && edit.begin}
          />
          <DoneCheck title={line} done={done} disabled={busy} onToggle={() => void run(() => onSetDone(row, !done))} />
        </div>
      </div>
      {sideSessions.length > 0 && (
        // Side sessions carry no card actions of their own.
        <FoldedRows count={sideCount(sideSessions.length)} label="Side sessions" rows={sideSessions}>
          <SideRows rows={sideSessions} now={now} busy={busy} onView={onView} onOpen={(id) => void run(() => onOpen(id))} />
        </FoldedRows>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}

/**
 * "Waiting on you in X" under a card's title: X is the session that needs Chad, a link that opens its thread. Its
 * accessible name is its text, so it never repeats the title's "Open X" (a session card's title opens X too).
 */
export function WaitingLine({ row, onOpen }: { row: OutsideRow; onOpen(row: OutsideRow): void }) {
  const title = rowTitle(row)
  return (
    <button type="button" className={styles.open} onClick={() => onOpen(row)}>
      <Text variant="body-sm" tone="secondary" as="span" className={styles.titleLine} title={title}>
        Waiting on you in <span className={styles.waitingLink}>{title}</span>
      </Text>
    </button>
  )
}

/**
 * Rows under a card behind a quiet disclosure line: their count and each one's status icon. A list folded by default
 * keeps the icons on its line; one open by default shows them only while folded.
 */
export function FoldedRows({
  count,
  label,
  rows,
  defaultOpen = false,
  children,
}: {
  /** The line's text, such as "2 side sessions". */
  count: string
  /** The open list's name. */
  label: string
  rows: { row: OutsideRow; placement: Placement }[]
  defaultOpen?: boolean
  /** The rows (SessionRow). */
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className={sideStyles.side}>
      <FoldToggle open={open} onToggle={() => setOpen(!open)} text={count}>
        {(!open || !defaultOpen) && (
          <span aria-hidden className={sideStyles.icons}>
            {rows.map(({ row, placement }) => (
              <CardIcon key={row.id} column={placement.column} unseen={placement.unseen} background={placement.background} jobs={placement.jobs} />
            ))}
          </span>
        )}
      </FoldToggle>
      {open && (
        <ul aria-label={label} className={sideStyles.list}>
          {children}
        </ul>
      )}
    </div>
  )
}

/** "N side sessions": the count a side-session disclosure shows or names. */
export const sideCount = (n: number): string => `${n} side session${n === 1 ? '' : 's'}`

/** A quiet disclosure button: a chevron that turns when open, its text, then anything else given (status icons). */
export function FoldToggle({
  open,
  onToggle,
  text,
  children,
  ...button
}: {
  open: boolean
  onToggle(): void
  text: string
  children?: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'onClick' | 'className'>) {
  return (
    <button {...button} type="button" className={sideStyles.toggle} aria-expanded={open} onClick={onToggle}>
      <ChevronRight size={12} aria-hidden className={open ? sideStyles.chevronOpen : sideStyles.chevron} />
      <Text variant="body-xs" tone="tertiary" as="span">
        {text}
      </Text>
      {children}
    </button>
  )
}

/** Side sessions as compact rows (SessionRow), newest first; they carry no card actions of their own. */
export function SideRows({
  rows,
  now,
  busy,
  onView,
  onOpen,
}: {
  rows: SessionFamily['children']
  now: number
  busy: boolean
  onView(row: OutsideRow): void
  onOpen(id: string): void
}) {
  return rows.map(({ row, placement }) => (
    <SessionRow key={row.id} row={row} placement={placement} at={activityAt(row)} now={now} busy={busy} onView={onView} onOpen={onOpen} />
  ))
}

/**
 * One session as a compact row under a card: its status, its title (opening `opens` inside Orbit, its own thread
 * unless another is given), any badge, its age and, when it lives in an app, the out-arrow that opens it there. Actions
 * given sit after the out-arrow, quiet until the row is hovered. `below` (a group member's side sessions) sits under the
 * row in the same list item; `rowProps` (a member's drag) go on the row itself, so they do not reach what is below.
 */
export function SessionRow({
  row,
  placement,
  opens = row,
  at,
  now,
  busy,
  onView,
  onOpen,
  badge,
  actions,
  below,
  rowProps,
  label,
  ownPlacement = placement,
}: {
  row: OutsideRow
  placement: Placement
  /** Where the session itself sits when `placement` is its family's (a group member's); `placement` when absent. */
  ownPlacement?: Placement
  opens?: OutsideRow
  /** When it was last active (ISO). */
  at: string
  now: number
  busy: boolean
  onView(row: OutsideRow): void
  onOpen(id: string): void
  badge?: ReactNode
  actions?: ReactNode
  below?: ReactNode
  rowProps?: Omit<HTMLAttributes<HTMLElement>, 'className'>
  /** The list item's name (a group member's title). */
  label?: string
}) {
  const line = rowTitle(row)
  const app = row.opensIn ? PROVIDER_LABEL[row.opensIn] : null
  const step = liveTurn(placement, [{ row, placement: ownPlacement }])
  const out = app && (
    <HoverTooltip content={`Open in ${app}`} focusable={false} className={actions ? undefined : styles.outWrap}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowUpRight />} aria-label={`Open ${line} in ${app}`} disabled={busy} onClick={() => onOpen(row.id)} />
    </HoverTooltip>
  )
  return (
    <li aria-label={label}>
      <div {...rowProps} className={sideStyles.row}>
        <CardIcon column={placement.column} unseen={placement.unseen} background={placement.background} jobs={placement.jobs} />
        <TicketChip tickets={row.tickets} />
        <button type="button" className={sideStyles.title} aria-label={`Open ${rowTitle(opens)}`} onClick={() => onView(opens)}>
          <Text variant="body-sm" as="span" className={styles.titleLine} title={line}>
            {line}
          </Text>
        </button>
        {badge}
        <Text variant="body-xs" tone="tertiary" as="span" className={sideStyles.age}>
          {step ? <TurnTimer {...step} /> : ageText(at, now, placement.lastSeenWorking)}
        </Text>
        {actions ? (
          <span className={sideStyles.actions}>
            {out}
            {actions}
          </span>
        ) : (
          out
        )}
      </div>
      {below}
    </li>
  )
}

/**
 * A folder-plus icon that opens the open goals and "New goal…"; picking one files the session there. With onRename,
 * Rename follows them and opens the card's title for editing.
 */
function AddToGoal({
  title,
  goals,
  disabled,
  onPick,
  onNewGoal,
  onRename,
}: {
  title: string
  goals: Goal[]
  disabled: boolean
  onPick(goalId: string): void
  onNewGoal(): void
  onRename?(): void
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const items: MenuItem[] = [
    ...openGoalItems(goals, onPick),
    { label: 'New goal…', onSelect: onNewGoal },
    ...(onRename ? [{ label: 'Rename', onSelect: onRename }] : []),
  ]
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      {/* The button names itself to keyboard and screen-reader users; the tooltip is for the pointer. */}
      <HoverTooltip content="Add to goal" focusable={false}>
        <Button
          ref={triggerRef}
          hierarchy="ghost"
          size="xs"
          iconOnly
          startIcon={<FolderPlus />}
          aria-label={`Add ${title} to a goal`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen(!open)}
        />
      </HoverTooltip>
      {open && <MenuList label="Add to goal" items={items} onClose={close} className={styles.menu} />}
    </div>
  )
}
