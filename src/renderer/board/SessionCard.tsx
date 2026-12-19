import { Button, HoverTooltip, Input, Tag, Text, VisuallyHidden } from '@orbit/design-system'
import { ArrowUpRight, ChevronRight, Pencil } from 'lucide-react'
import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode } from 'react'
import { costLines } from '../../shared/cost'
import { activityAt, familyOpens, isLive, rowTitle } from '../../shared/outside'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { formatAgo } from '../../shared/status'
import { SESSION_TITLE_MAX } from '../../shared/thread'
import type { BoardColumn, Placement, SessionFamily } from '../../shared/outside'
import type { NeedsYouReason, OutsideRow, SessionStep } from '../../shared/types'
import { PROVIDER_LABEL } from '../composer/send'
import { useAction } from '../state/useAction'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './Board.module.css'
import groupStyles from './groupCard.module.css'
import { CardSignals } from '../state/signals'
import sideStyles from './sideSessions.module.css'
import { HOST, HostBadge, WorktreeBadge } from './brands'
import { folderSummary } from './folders'
import { COLUMN_LOOK, placementLook } from './look'
import { CardIcon, DoneCheck, PinButton, ReasonTag, type ApproveAction } from './status'
import { CardChecks } from './ChecksChip'
import { GitChip } from './GitChip'
import { TicketChip } from './TicketChip'
import { useTurnTime } from '../state/useNow'
import { stepLine } from '../thread/toolViews'
import { ShiftLine } from '../shifts/ShiftLinks'

/**
 * What the dot's card says while its realtime socket is down and Orbit reads its conversation every minute instead
 * (spec item 5): new messages can take that long to show.
 */
export const DOT_POLLING = 'Not live, checking every minute'

/** The parts as one run of text, a middle dot between each, empty parts left out. */
function dotted(parts: ReactNode[]): ReactNode {
  return parts.filter(Boolean).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </Fragment>
  ))
}

/** A card active this recently shows its title on a band of its column's color. */
export const FRESH_MS = 60 * 60_000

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
  card: Pick<Placement, 'column' | 'background'>,
  rows: readonly { row: OutsideRow; placement: Pick<Placement, 'column' | 'background'> }[],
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

/** A running turn's time after "Working", moving on every second (useTurnTime): only a timer with a start ticks. */
function TurnTime({ startedAt }: { startedAt: string }) {
  const time = useTurnTime(startedAt)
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
  column: BoardColumn
  /** In Needs you: why it waits (its own reason, or the waiting side session's), shown as a chip on its foot. */
  reason?: NeedsYouReason
  /** Where the session itself sits, its side sessions aside; the card's own placement when absent. */
  ownPlacement?: Pick<Placement, 'column' | 'background'>
  /** Its turn ended while this many background jobs (its own and its side sessions') still run; 0 when not. */
  background: number
  /** Those jobs' names, as far as known: the card's line and its icon's hover name them. */
  jobs?: string[]
  /** It finished after Chad last looked at it. */
  unseen: boolean
  /** Chad marked its session done (it sits in Previous work until it is active again, or in Recent while pinned). */
  done: boolean
  /** The card as a whole is done (its placement's done: no side session lifts it); `done` when absent. */
  cardDone?: boolean
  now: number
  /** Opens its thread inside Orbit. */
  onView(row: OutsideRow): void
  onApprove?: ApproveAction
  /** Shows its shift (row.shift) on the Shifts tab; without it the card shows no shift line. */
  onViewShift?(shiftRunId: string): void
  sessionExtensions?(row: OutsideRow): ReactNode
  /** Opens it in the app it lives in (when it has one). */
  onOpen(id: string): Promise<unknown>
  /** Marks it done, or not done. */
  onSetDone(row: OutsideRow, done: boolean): Promise<unknown>
  /** Renames the session; without it the card has no Rename. */
  onRename?(row: OutsideRow, title: string): Promise<unknown>
  /** Chad pinned it: it sits first in its column. */
  pinned?: boolean
  /** Pins or unpins it by its card key. */
  onPin?(cardKey: string, pinned: boolean): Promise<unknown>
  /** Makes it draggable and a drop target (useCardDrag). */
  dragProps?: Pick<HTMLAttributes<HTMLLIElement>, 'draggable' | 'onDragStart' | 'onDragEnd' | 'onDragOver' | 'onDragLeave' | 'onDrop'>
  /** A dragged card held over it would be taken. */
  dropActive?: boolean
  /**
   * It is the card of a provider keeping one conversation of its own (the dot), read over a socket that is down, so
   * Orbit reads its conversation every minute instead: the card says so (the board reads the dot's state once).
   */
  polling?: boolean
}

/**
 * A session Orbit tracks (started in a terminal, Claude desktop or the Codex app, or a run Orbit drives), in its live
 * column. Its column shows as an icon and color, new output as a filled dot, its recency as
 * a band on its title while fresh, and in Needs you why it waits as a chip on its foot; where it is hosted is the
 * Anthropic or OpenAI mark at the title bar's right, whose tooltip also gives what the card's work would cost at API
 * prices (costLines) once its record's usage is read. The card body opens its thread in Orbit, or the side session's
 * when one waits on Chad; the out-arrow beside it opens it in its own app. The actions are icons (Pin, Rename, Mark
 * done) that name themselves on hover and to screen readers. Every control is its own button: none nests. Rename turns
 * the title into a field (Enter or leaving it saves, Escape cancels). The card drags
 * onto another session card to group the two, or onto a group card to join it.
 */
export function SessionCard({ now, activeAt, cardDone, ownPlacement, sideSessions, ...props }: SessionCardProps) {
  // A drag can start or end on another card. Forward events to the latest committed
  // drop handlers without redrawing this card whenever the board refreshes.
  const latest = useRef(props.dragProps)
  useLayoutEffect(() => { latest.current = props.dragProps })
  const drag = useMemo<SessionCardProps['dragProps']>(() => ({
    draggable: props.dragProps?.draggable,
    onDragStart: (e) => latest.current?.onDragStart?.(e),
    onDragEnd: (e) => latest.current?.onDragEnd?.(e),
    onDragOver: (e) => latest.current?.onDragOver?.(e),
    onDragLeave: (e) => latest.current?.onDragLeave?.(e),
    onDrop: (e) => latest.current?.onDrop?.(e),
  }), [props.dragProps?.draggable])
  const at = activeAt ?? activityAt(props.row)
  const fresh = props.column !== 'previous' && !(cardDone ?? props.done) && now - Date.parse(at) < FRESH_MS
  const live = liveTurn(props, [{ row: props.row, placement: ownPlacement ?? props }, ...(sideSessions ?? [])])
  // The clock advances on every board update. Only a family needs the raw time for its side rows.
  return (
    <CardView
      {...props}
      dragProps={props.dragProps && drag}
      fresh={fresh}
      age={live ? null : formatAgo(at, now)}
      liveProvider={live?.provider}
      liveStep={live?.step}
      family={sideSessions?.length ? { rows: sideSessions, now } : undefined}
    />
  )
}

type CardViewProps = Omit<SessionCardProps, 'now' | 'activeAt' | 'cardDone' | 'ownPlacement' | 'sideSessions'> & {
  fresh: boolean
  age: string | null
  family?: { rows: SessionFamily['children']; now: number }
  liveProvider?: LiveTurn['provider']
  liveStep?: SessionStep
}

const CardView = memo(function CardView({
  row,
  family,
  waitingOn = null,
  fresh,
  age,
  column,
  reason,
  background,
  liveProvider,
  liveStep,
  jobs,
  unseen,
  done,
  onView,
  onApprove,
  onViewShift,
  sessionExtensions,
  onOpen,
  onSetDone,
  onRename,
  pinned = false,
  onPin = async () => {},
  dragProps,
  dropActive = false,
  polling = false,
}: CardViewProps) {
  const sideSessions = family?.rows ?? []
  const { run, busy, error } = useAction()
  // The dot's card is Chad's own assistant: its title always on a band of the theme's lilac, "New" beside its host
  // mark while its answers wait unread, and
  // always first in its column (arrangeBoard), so it carries no Pin and no Mark done.
  const assistant = PROVIDER_TRAITS[row.provider].oneConversation
  const line = rowTitle(row)
  const folders = row.folder ? folderSummary(row.folder, row.extraFolders) : null
  const edit = useInlineEdit(line, (title) => void run(() => onRename!(row, title)))
  const opens = familyOpens({ row, waitingOn })
  const status = [placementLook({ column, unseen, background, jobs }).note, polling && DOT_POLLING, age].filter(Boolean).join(' · ')
  const className = [styles.card, fresh ? styles.fresh : '', dropActive ? styles.dropTarget : '', assistant ? styles.assistant : '']
    .filter(Boolean)
    .join(' ')
  const app = row.opensIn ? PROVIDER_LABEL[row.opensIn] : null
  // The card's cost is its own and its side sessions' together.
  const costs = costLines(row.cost, sideSessions.map((s) => s.row.cost))
  const host = row.route ?? row.provider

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
          {/* Right-aligned beside the host mark. Seen, not heard: the status icon already says "New output". */}
          {assistant && unseen && (
            <Tag color="lilac" aria-hidden className={styles.newTag}>
              New
            </Tag>
          )}
          {row.worktree && <WorktreeBadge worktree={row.worktree} />}
          <HoverTooltip
            content={[`Hosted by ${HOST[host]}`, ...costs].map((text) => (
              <div key={text}>{text}</div>
            ))}
            focusable={false}
            data-host={host}
          >
            <HostBadge provider={host} />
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
      {sessionExtensions?.(row)}
      <CardSignals rows={[row, ...sideSessions.map((c) => c.row)]} onView={onView} />
      {waitingOn && <WaitingLine row={waitingOn} onOpen={onView} />}
      {row.shift && onViewShift && <ShiftLine link={row.shift} onView={onViewShift} />}
      <div className={styles.foot}>
        <ReasonTag reason={reason} row={opens} onApprove={onApprove} />
        {/* One run of text that wraps at spaces: the folder (its full path on hover), the git chip inline, the status. */}
        <Text variant="body-xs" tone="tertiary" as="span" className={styles.meta}>
          <VisuallyHidden>{PROVIDER_LABEL[row.provider]}</VisuallyHidden>
          {dotted([
            folders && <span title={folders.title}>{folders.label}</span>,
            row.git && <GitChip git={row.git} density="card" />,
            row.checks?.length ? <CardChecks checks={row.checks} /> : null,
            status,
            liveProvider && liveStep && <TurnTimer provider={liveProvider} step={liveStep} />,
          ])}
        </Text>
        <div className={styles.iconActions}>
          {/* The dot's card is never done and always leads: it keeps only Rename. */}
          {!assistant && (
            <PinButton title={line} pinned={pinned} disabled={busy} onToggle={() => void run(() => onPin(row.cardKey, !pinned))} />
          )}
          {onRename && <RenameButton title={line} disabled={busy} onRename={edit.begin} />}
          {!assistant && <DoneCheck title={line} done={done} pinned={pinned} disabled={busy} onToggle={() => void run(() => onSetDone(row, !done))} />}
        </div>
      </div>
      {family && (
        <FoldedRows count={sideCount(sideSessions.length)} label="Side sessions" rows={sideSessions}>
          <SideRows
            rows={sideSessions}
            now={family.now}
            busy={busy}
            onView={onView}
            sessionExtensions={sessionExtensions}
            onOpen={(id) => void run(() => onOpen(id))}
            onSetDone={(side, sideDone) => void run(() => onSetDone(side, sideDone))}
          />
        </FoldedRows>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
})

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

/**
 * A card's sessions as compact rows (SessionRow): its side sessions on the card, or the card's other sessions (its top
 * one too) in the title's list. Given onSetDone, each has its own done check: marking one done marks only it.
 */
export function SideRows({
  rows,
  now,
  busy,
  onView,
  onOpen,
  onSetDone,
  sessionExtensions,
}: {
  rows: SessionFamily['children']
  now: number
  busy: boolean
  onView(row: OutsideRow): void
  onOpen(id: string): void
  onSetDone?(row: OutsideRow, done: boolean): void
  sessionExtensions?(row: OutsideRow): ReactNode
}) {
  return rows.map(({ row, placement }) => (
    <SessionRow
      key={row.id}
      row={row}
      placement={placement}
      at={activityAt(row)}
      now={now}
      busy={busy}
      onView={onView}
      onOpen={onOpen}
      below={sessionExtensions?.(row)}
      // The dot is never done (sessionPlacement): a dot row shows no check, as its own card does not.
      actions={
        onSetDone &&
        !PROVIDER_TRAITS[row.provider].oneConversation && (
          <DoneCheck title={rowTitle(row)} done={placement.done} disabled={busy} onToggle={() => onSetDone(row, !placement.done)} />
        )
      }
    />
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
        {row.checks?.length ? <CardChecks compact checks={row.checks} /> : null}
        {badge}
        <Text variant="body-xs" tone="tertiary" as="span" className={sideStyles.age}>
          {step ? <TurnTimer {...step} /> : formatAgo(at, now)}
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

/** A pencil that turns the card's title into a field. */
function RenameButton({ title, disabled, onRename }: { title: string; disabled: boolean; onRename(): void }) {
  return (
    <HoverTooltip content="Rename" focusable={false}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<Pencil />} aria-label={`Rename ${title}`} disabled={disabled} onClick={onRename} />
    </HoverTooltip>
  )
}
