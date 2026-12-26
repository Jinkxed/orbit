import type { SessionExtensions } from '../plugins/SessionExtensions'
import { Button, DropdownMenu, HoverTooltip, Input, Tag, Text, useDropdown, VisuallyHidden } from '@orbit/design-system'
import { ArrowRight, ArrowUpRight, ChevronRight, CornerDownRight, Layers } from 'lucide-react'
import { Fragment, memo, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode, Ref, RefObject } from 'react'
import { rowUrl } from '../../shared/board'
import { costLines } from '../../shared/cost'
import { activityAt, familyOpens, isLive, rowTitle } from '../../shared/outside'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { formatAgo, NEEDS_YOU_LABEL, sameAge } from '../../shared/status'
import { SESSION_TITLE_MAX } from '../../shared/thread'
import type { BoardColumn, Placement, SessionFamily } from '../../shared/outside'
import type { NeedsYouReason, OutsideRow, SessionStep } from '../../shared/types'
import { PROVIDER_LABEL } from '../composer/send'
import { showLinks } from '../links/LinkActions'
import { MoreMenu, type MenuItem } from '../MenuList'
import { sameData } from '../state/shareRows'
import { useAction } from '../state/useAction'
import { useCopy } from '../state/useCopy'
import { useInlineEdit } from '../state/useInlineEdit'
import styles from './Board.module.css'
import groupStyles from './groupCard.module.css'
import { CardSignals } from '../state/signals'
import { Disclosures, useSideList, type SideFilter, type SideVisits } from './sideVisits'
import sideStyles from './sideSessions.module.css'
import { sessionMenuId } from './boardCards'
import { HOST, HostBadge, OrbitManagedMark, WorktreeBadge } from './brands'
import { folderSummary } from './folders'
import { COLUMN_LOOK, placementLook } from './look'
import { CardIcon, DoneCheck, PinButton, ReasonTag, StatusIcon, type ApproveAction } from './status'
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

/** The first hour of activity gets the strongest emphasis. */
export const FRESH_MS = 60 * 60_000

// Use the board's existing minute clock. A change within the same displayed
// minute must not invalidate a memoized card. Keep a faint fill until read.
export function unreadFill(ageMs: number) {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000))
  return `${4 + Math.round(20 * 2 ** (-minutes / 15))}%`
}

/** A single session's freshness, unread shading and age only change at elapsed minute
 * boundaries or local midnight. A running timer has its own subscription. */
export function sameSingleCardTime(row: OutsideRow, before: number, after: number) {
  if (before === after) return true
  const iso = activityAt(row)
  const at = Date.parse(iso)
  return Math.floor((before - at) / 60_000) === Math.floor((after - at) / 60_000) && sameAge(iso, before, after)
}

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
  sideVisits?: SideVisits
  /** The side session that put this card in Needs you, named under the title, and the one its body opens; null when none did. */
  waitingOn?: OutsideRow | null
  /** Newest activity (ISO), restricted to unread results in the Unread section. */
  activeAt?: string
  column: BoardColumn
  /** In Needs you: why it waits (its own reason, or the waiting side session's), shown beside the session that waits. */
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
  sessionExtensions?: SessionExtensions
  /** Opens it in the app it lives in (when it has one). */
  onOpen(id: string): Promise<unknown>
  /** Marks it done, or not done. */
  onSetDone(row: OutsideRow, done: boolean): Promise<unknown>
  /** Renames the session; without it the card has no Rename. */
  onRename?(row: OutsideRow, title: string): Promise<unknown>
  /** Pinned cards stay on the board and collapse when read in Recent. */
  pinned?: boolean
  /** An individually displayed member can pin its group or have a direct child pin. */
  pinKey?: string
  pinTitle?: string
  parentTitle?: string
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
 * A session's title opens its thread or the side session waiting for a reply. Pin and Done act on the parent,
 * as do Open in app and Rename in its menu. The host before the folder gives the family's cost on hover.
 * The counts at the right unfold all side sessions, just those working, or those with new results.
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
  const elapsed = now - Date.parse(at)
  const compact = props.column === 'recent' && !!props.pinned && !props.unseen
  const [expanded, setExpanded] = useState(false)
  const collapsed = compact && !expanded
  const fresh = props.column !== 'recent' && props.column !== 'previous' && !(cardDone ?? props.done) && elapsed < FRESH_MS
  const fill = props.column === 'recent' && props.unseen && !PROVIDER_TRAITS[props.row.provider].oneConversation
    ? unreadFill(elapsed) : undefined
  const live = liveTurn(props, [{ row: props.row, placement: ownPlacement ?? props }, ...(sideSessions ?? [])])
  // The clock advances on every board update. Only a family needs the raw time for its side rows.
  return (
    <CardView
      {...props}
      dragProps={props.dragProps && drag}
      expandPin={compact ? setExpanded : undefined}
      collapsed={collapsed}
      fresh={fresh}
      fill={fill}
      age={collapsed || live ? null : formatAgo(at, now)}
      liveProvider={live?.provider}
      liveStep={live?.step}
      family={sideSessions?.length ? { rows: sideSessions, now } : undefined}
    />
  )
}

type CardViewProps = Omit<SessionCardProps, 'now' | 'activeAt' | 'cardDone' | 'ownPlacement' | 'sideSessions'> & {
  expandPin?: (value: boolean) => void
  collapsed: boolean
  fresh: boolean
  fill?: string
  age: string | null
  family?: { rows: SessionFamily['children']; now: number }
  liveProvider?: LiveTurn['provider']
  liveStep?: SessionStep
}

type Side = SessionFamily['children'][number]

function sameSide(a: Side, b: Side, before: number, after: number) {
  return a.row === b.row && sameData(a.placement, b.placement) &&
    (before === after || !!liveTurn(b.placement, [b]) || sameAge(activityAt(b.row), before, after))
}

function openLabel(opens: OutsideRow, from?: string) {
  return from ? `Open ${rowTitle(opens)} from ${from}` : `Open ${rowTitle(opens)}`
}

// Board placement rebuilds the job names and side rows. Compare their content and the ages a
// side list would display, keeping React's identity check for every other prop, including actions.
function sameCard(a: CardViewProps, b: CardViewProps): boolean {
  const keys = Object.keys(a) as (keyof CardViewProps)[]
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(b, key)) return false
    if (key !== 'jobs' && key !== 'family' && !Object.is(a[key], b[key])) return false
  }
  if (!sameData(a.jobs, b.jobs)) return false
  const before = a.family, after = b.family
  if (!before || !after) return before === after
  return before.rows.length === after.rows.length &&
    before.rows.every((side, i) => sameSide(side, after.rows[i]!, before.now, b.collapsed ? before.now : after.now))
}

const CardView = memo(function CardView({
  row,
  family,
  sideVisits,
  waitingOn = null,
  expandPin,
  collapsed,
  fresh,
  fill,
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
  pinKey,
  pinTitle,
  parentTitle,
  onPin = async () => {},
  dragProps,
  dropActive = false,
  polling = false,
}: CardViewProps) {
  const sideSessions = family?.rows ?? []
  const { run, busy, error } = useAction()
  // The dot always leads its column and cannot be pinned or marked done.
  const assistant = PROVIDER_TRAITS[row.provider].oneConversation
  const link = rowUrl(row)
  const line = rowTitle(row)
  const folders = row.folder ? folderSummary(row.folder, row.extraFolders) : null
  const edit = useInlineEdit(line, (title) => void run(() => onRename!(row, title)))
  const opens = familyOpens({ row, waitingOn })
  const status = [placementLook({ column, unseen, background, jobs }).note, polling && DOT_POLLING, age].filter(Boolean).join(' · ')
  const className = [
    styles.card, expandPin && styles.compact, fill && styles.unread, fresh && styles.fresh,
    dropActive && styles.dropTarget, assistant && styles.assistant,
  ]
    .filter(Boolean)
    .join(' ')
  const titleButton = useRef<HTMLButtonElement>(null)
  const allButton = useRef<HTMLButtonElement>(null)
  const sideFocus = useRef<HTMLElement | null>(null)
  // A live update can remove a focused count or filtered row while its parent stays on screen.
  useLayoutEffect(() => {
    if (sideFocus.current && !sideFocus.current.isConnected) {
      sideFocus.current = null
      if (document.activeElement === document.body) (allButton.current ?? titleButton.current)?.focus({ preventScroll: true })
    }
  })
  const trackFocus = {
    onFocus: (event: React.FocusEvent) => { sideFocus.current = event.target as HTMLElement },
    onBlur: () => { sideFocus.current = null },
  }
  const { filter, setFilter, lastId } = useSideList(sideVisits, row, sideSessions)
  const sides = family && !collapsed ? sideGroups(family.rows, !!waitingOn) : undefined
  // A live update can remove the last match. Close the list with its toggle, even if new matches arrive later.
  const visible = filter && sides?.[filter]
  if (!collapsed && filter && !visible?.length) setFilter(null)
  // The card's cost is its own and its side sessions' together.
  const costs = collapsed ? [] : costLines(row.cost, sideSessions.map((s) => s.row.cost))
  const host = row.route ?? row.provider
  const managed = row.startedByManagedAgent && `Started by Orbit Managed using ${PROVIDER_LABEL[row.provider]}`

  return (
    // While its title is a field the card does not drag, so a drag inside the field selects text.
    <li
      {...dragProps}
      draggable={dragProps?.draggable && !edit.editing}
      className={className}
      aria-label={line}
      data-card-key={row.cardKey}
      style={{ '--card-status': COLUMN_LOOK[column].color, '--unread-fill': fill } as CSSProperties}
    >
      <div className={styles.band}>
        {/* The status icon and ticket chip sit outside the title's button: the chip is a button of its own. */}
        <CardIcon onBoard column={column} unseen={unseen} background={background} jobs={jobs} />
        {expandPin && <FoldToggle aria-label={`Details for ${line}`} open={!collapsed} onToggle={() => expandPin(collapsed)} />}
        <TicketChip tickets={row.tickets} />
        {!edit.editing ? (
          <button
            type="button"
            ref={titleButton}
            className={`${styles.open} ${styles.bandOpen}`}
            aria-label={openLabel(opens, visible && waitingOn ? line : undefined)}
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
        {assistant && unseen && <Tag color="lilac" aria-hidden className={styles.newTag}>New</Tag>}
        <div className={styles.iconActions}>
          {!assistant && (
            <>
              <PinButton title={pinTitle ?? line} pinned={pinned} disabled={busy} onToggle={() => void run(() => onPin(pinKey ?? row.cardKey, !pinned))} />
              <DoneCheck title={line} done={done} pinned={pinned} disabled={busy} onToggle={() => void run(() => onSetDone(row, !done))} />
            </>
          )}
          {(row.opensIn || onRename || link || sessionExtensions) && (
            <SessionMenu
              link={link}
              title={line}
              titleButton={titleButton}
              row={row}
              sessionExtensions={sessionExtensions}
              disabled={busy}
              onOpen={() => void run(() => onOpen(row.id))}
              onRename={onRename && edit.begin}
            />
          )}
        </div>
      </div>
      {parentTitle && (
        <Text variant="body-xs" tone="secondary" className={styles.titleLine} title={`Side session of ${parentTitle}`}>
          <CornerDownRight aria-hidden size={11} /> <VisuallyHidden>Side session of </VisuallyHidden>{parentTitle}
        </Text>
      )}
      {sessionExtensions?.labels(row)}
      <CardSignals rows={[row, ...sideSessions.map((c) => c.row)]} onView={onView} />
      {row.shift && onViewShift && <ShiftLine link={row.shift} onView={onViewShift} />}
      {!collapsed && (
        <div className={styles.foot}>
          {!waitingOn && <ReasonTag reason={reason} row={row} onApprove={onApprove} />}
          <div className={styles.details}>
            <span className={styles.host}>
              {row.worktree && <WorktreeBadge worktree={row.worktree} />}
              <HoverTooltip
                content={[...(managed ? [managed] : []), `Hosted by ${HOST[host]}`, ...costs].map((text) => (
                  <div key={text}>{text}</div>
                ))}
                focusable={false}
                data-host={host}
              >
                {managed ? (
                  <>
                    <OrbitManagedMark />
                    <VisuallyHidden>{`${managed}, ${HOST[host]}`}</VisuallyHidden>
                  </>
                ) : <HostBadge provider={host} />}
                {costs.length > 0 && <VisuallyHidden>{`, ${costs.join(', ')}`}</VisuallyHidden>}
              </HoverTooltip>
            </span>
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
          </div>
          {sides && (
            <div {...trackFocus} className={sideStyles.counts}>
              <SideCounts sides={sides} filter={filter} onChange={setFilter} allButton={allButton} />
            </div>
          )}
        </div>
      )}
      {waitingOn && <ReviewRow row={waitingOn} reason={reason} onOpen={onView} onApprove={onApprove} />}
      {!collapsed && family && visible && (
        <ul {...trackFocus} data-parent-menu={sessionMenuId(row.cardKey)} aria-label="Side sessions" className={`${sideStyles.side} ${sideStyles.list}`}>
          <SideRows
            rows={visible}
            lastId={lastId}
            now={family.now}
            busy={busy}
            onView={onView}
            sessionExtensions={sessionExtensions}
            onOpen={(id) => void run(() => onOpen(id))}
            onSetDone={(side, sideDone) => void run(() => onSetDone(side, sideDone))}
          />
        </ul>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}, sameCard)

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
 * A group's members start open except on a compact pin.
 */
export function FoldedRows({
  groupKey,
  compact,
  count,
  label,
  rows,
  children,
}: {
  groupKey: string
  compact?: boolean
  /** The line's text, such as "2 sessions". */
  count: string
  /** The open list's name. */
  label: string
  rows: { row: OutsideRow; placement: Placement }[]
  /** The rows (SessionRow). */
  children: () => ReactNode
}) {
  const closed = useContext(Disclosures)?.closedGroups
  const [fold, setFold] = useState(() => ({ compact, open: !compact && !closed?.has(groupKey) }))
  const open = fold.compact === compact ? fold.open : !compact
  if (fold.compact !== compact) setFold({ compact, open })
  function toggle() {
    if (open) closed?.add(groupKey)
    else closed?.delete(groupKey)
    setFold({ compact, open: !open })
  }
  return (
    <div className={sideStyles.side}>
      <FoldToggle open={open} onToggle={toggle} text={count}>
        {!open && !compact && (
          <span aria-hidden className={sideStyles.icons}>
            {rows.map(({ row, placement }) => (
              <CardIcon key={row.id} column={placement.column} unseen={placement.unseen} background={placement.background} jobs={placement.jobs} />
            ))}
          </span>
        )}
      </FoldToggle>
      {open && (
        <ul aria-label={label} className={sideStyles.list}>
          {children()}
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
  text?: string
  children?: ReactNode
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'onClick' | 'className'>) {
  return (
    <button {...button} type="button" className={sideStyles.toggle} aria-expanded={open} onClick={onToggle}>
      <ChevronRight size={12} aria-hidden className={open ? sideStyles.chevronOpen : sideStyles.chevron} />
      {text && <Text variant="body-xs" tone="tertiary" as="span">{text}</Text>}
      {children}
    </button>
  )
}

interface SideActions {
  onView(row: OutsideRow): void
  onOpen(id: string): void
  onSetDone(row: OutsideRow, done: boolean): void
}

interface SideDisplay {
  now: number
  busy: boolean
  sessionExtensions?: SessionExtensions
}

/** A live sibling can move ahead of the visited row. Keep unchanged rows and their actions intact. */
export function SideRows({ rows, lastId, now, busy, sessionExtensions, ...actions }: SideActions & SideDisplay & {
  rows: SessionFamily['children']
  lastId?: string
}) {
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions })
  const handlers = useMemo<SideActions>(() => ({
    onView: (row) => latest.current.onView(row),
    onOpen: (id) => latest.current.onOpen(id),
    onSetDone: (row, done) => latest.current.onSetDone(row, done),
  }), [])
  return rows.map((side) => (
    <SideRow
      key={side.row.id}
      side={side}
      lastVisited={side.row.id === lastId}
      now={now}
      busy={busy}
      sessionExtensions={sessionExtensions}
      actions={handlers}
    />
  ))
}

const SideRow = memo(function SideRow({ side, lastVisited, now, busy, sessionExtensions, actions }: SideDisplay & {
  side: Side
  lastVisited: boolean
  actions: SideActions
}) {
  const { row, placement } = side
  return (
    <SessionRow
      row={row}
      placement={placement}
      at={activityAt(row)}
      lastVisited={lastVisited}
      now={now}
      busy={busy}
      onView={actions.onView}
      onOpen={actions.onOpen}
      sessionExtensions={sessionExtensions}
      actions={!PROVIDER_TRAITS[row.provider].oneConversation && (
        <DoneCheck title={rowTitle(row)} done={placement.done} disabled={busy} onToggle={() => actions.onSetDone(row, !placement.done)} />
      )}
    />
  )
}, (a, b) => a.busy === b.busy && a.lastVisited === b.lastVisited && a.actions === b.actions &&
  a.sessionExtensions === b.sessionExtensions && sameSide(a.side, b.side, a.now, b.now))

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
  lastVisited,
  at,
  now,
  busy,
  onView,
  onOpen,
  badge,
  sessionExtensions,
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
  lastVisited?: boolean
  /** When it was last active (ISO). */
  at: string
  now: number
  busy: boolean
  onView(row: OutsideRow): void
  onOpen(id: string): void
  badge?: ReactNode
  sessionExtensions?: SessionExtensions
  actions?: ReactNode
  below?: ReactNode
  rowProps?: Omit<HTMLAttributes<HTMLElement>, 'className'>
  /** The list item's name (a group member's title). */
  label?: string
}) {
  const line = rowTitle(row)
  const app = row.opensIn ? PROVIDER_LABEL[row.opensIn] : null
  const step = liveTurn(placement, [{ row, placement: ownPlacement }])
  const time = step ? <TurnTimer {...step} /> : formatAgo(at, now)
  const titleButton = useRef<HTMLButtonElement>(null)
  const link = rowUrl(row)
  const hasActions = !!actions || !!sessionExtensions || !!link
  const out = app && (
    <HoverTooltip content={`Open in ${app}`} focusable={false} className={hasActions ? undefined : styles.outWrap}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowUpRight />} aria-label={`Open ${line} in ${app}`} disabled={busy} onClick={() => onOpen(row.id)} />
    </HoverTooltip>
  )
  return (
    <li aria-label={label}>
      <div {...rowProps} className={sideStyles.row}>
        <CardIcon column={placement.column} unseen={placement.unseen} background={placement.background} jobs={placement.jobs} />
        <TicketChip tickets={row.tickets} />
        <button
          ref={titleButton}
          type="button"
          className={sideStyles.title}
          aria-label={openLabel(opens, below && opens !== row ? line : undefined)}
          onClick={() => onView(opens)}
        >
          <Text variant="body-sm" as="span" className={styles.titleLine} title={line}>
            {line}
          </Text>
        </button>
        {row.checks?.length ? <CardChecks compact checks={row.checks} /> : null}
        {badge}
        <Text variant="body-xs" tone={lastVisited ? 'accent-blue' : 'tertiary'} as="span" className={sideStyles.age}>
          {lastVisited && <VisuallyHidden>Last visited side session, </VisuallyHidden>}
          {lastVisited ? <b>{time}</b> : time}
        </Text>
        {hasActions ? (
          <div className={sideStyles.actions}>
            {out}
            {actions}
            {(link || sessionExtensions) && <SessionMenu link={link} title={line} titleButton={titleButton} row={row} sessionExtensions={sessionExtensions} disabled={busy} />}
          </div>
        ) : (
          out
        )}
      </div>
      {sessionExtensions?.labels(row)}
      {below}
    </li>
  )
}

/** Only the priority request gets its own line. Reviewing it and approving it are separate actions. */
function ReviewRow({ row, reason, onOpen, onApprove }: {
  row: OutsideRow
  reason?: NeedsYouReason
  onOpen(row: OutsideRow): void
  onApprove?: ApproveAction
}) {
  const title = rowTitle(row)
  const reasonId = useId()
  return (
    <div className={styles.review}>
      <button
        type="button"
        className={styles.open}
        aria-label={`Review ${title}`}
        aria-describedby={reason && reasonId}
        onClick={() => onOpen(row)}
      >
        <CornerDownRight size={13} aria-hidden />
        <Text variant="body-xs" as="span" className={styles.titleLine} title={title}>
          <b>{title}</b>
        </Text>
        {reason && (
          <Text variant="body-xs" as="span" tone="tertiary" className={styles.reviewReason}>
            · <span id={reasonId}>{NEEDS_YOU_LABEL[reason]}</span>
          </Text>
        )}
        <Text variant="body-xs" as="span" tone="inherit" className={styles.reviewLink}>
          Review <ArrowRight size={13} aria-hidden />
        </Text>
      </button>
      <ReasonTag reason={reason} row={row} onApprove={onApprove} approvalOnly />
    </div>
  )
}

/** Full cards and compact rows share a menu for actions on this particular session. */
function SessionMenu({ title, titleButton, row, link, sessionExtensions, disabled, onOpen, onRename }: {
  link: string | null
  title: string
  titleButton: RefObject<HTMLButtonElement | null>
  row: OutsideRow
  sessionExtensions?: SessionExtensions
  disabled: boolean
  onOpen?(): void
  onRename?: () => void
}) {
  const dropdown = useDropdown()
  const { copied, copy, reset } = useCopy(link ?? '', 2000)
  useLayoutEffect(() => {
    if (dropdown.open) reset()
  }, [dropdown.open, reset])
  // Removing the last action can remove the focused menu and its trigger together.
  const { rootRef } = dropdown
  useLayoutEffect(() => {
    const root = rootRef.current
    return () => {
      if (root?.contains(document.activeElement)) titleButton.current?.focus({ preventScroll: true })
    }
  }, [rootRef, titleButton])
  // Compact rows already have an out-arrow. Close if a link or plugin change would retarget Enter.
  const app = onOpen && row.opensIn
  const actions = `${app}:${!!onRename}:${link}:${sessionExtensions?.menuKey}`
  const previous = useRef(actions)
  useLayoutEffect(() => {
    if (previous.current !== actions && dropdown.open) dropdown.close()
    previous.current = actions
  }, [actions, dropdown.open, dropdown.close])
  const items: MenuItem[] = []
  if (dropdown.open) {
    if (app && onOpen) items.push({ label: `Open in ${PROVIDER_LABEL[app]}`, disabled, onSelect: onOpen })
    if (onRename) items.push({ label: 'Rename', disabled, onSelect: onRename })
    if (link) {
      items.push({ label: 'Copy session link', onSelect: copy })
      items.push({ label: 'Linked work', onSelect: () => showLinks({ url: link }) })
    }
    if (sessionExtensions) items.push(...sessionExtensions.items(row, disabled))
  }
  // MoreMenu keys its list by label. A generated title arriving must not reset the keyboard selection.
  return (
    <MoreMenu compact triggerId={sessionMenuId(row.cardKey)} text={title} label="Session actions" items={items} dropdown={dropdown}
      feedback={copied && (
        <DropdownMenu className={styles.copyResult} role={copied === 'yes' ? 'status' : 'alert'}>
          <Text variant="body-xs">{copied === 'yes' ? 'Link copied' : 'Could not copy link'}</Text>
        </DropdownMenu>
      )}
    />
  )
}

type SideGroups = Record<SideFilter, SessionFamily['children']>

/** Keep board order in each list. A lone waiting child already has a shortcut unless the parent takes priority. */
function sideGroups(all: SessionFamily['children'], reviewing: boolean): SideGroups {
  const groups: SideGroups = { all, needs_you: [], working: [], recent: [] }
  for (const side of all) {
    const { column, unseen } = side.placement
    if (column === 'working' || column === 'needs_you' || (column === 'recent' && unseen)) groups[column].push(side)
  }
  if (reviewing && groups.needs_you.length === 1) groups.needs_you = []
  return groups
}

function SideCounts({ sides, filter, onChange, allButton }: {
  allButton: Ref<HTMLButtonElement>
  sides: SideGroups
  filter: SideFilter | null
  onChange(filter: SideFilter | null): void
}) {
  const count = (key: SideFilter, icon: ReactNode, suffix = '') => {
    const n = sides[key].length
    if (!n) return null
    const label = sideCount(n) + suffix
    const open = key === filter
    return (
      <HoverTooltip content={label} focusable={false}>
        <button
          type="button"
          ref={key === 'all' ? allButton : undefined}
          className={sideStyles.toggle}
          style={key !== 'all' ? { color: COLUMN_LOOK[key].color } : undefined}
          aria-label={label}
          aria-expanded={open}
          onClick={() => onChange(open ? null : key)}
        >
          {icon}
          <Text variant="body-xs" tone="inherit" as="span" className={open && key !== 'all' ? sideStyles.activeFilter : undefined}>
            {n}
          </Text>
          {key === 'all' && <ChevronRight size={11} aria-hidden className={open ? sideStyles.chevronOpen : sideStyles.chevron} />}
        </button>
      </HoverTooltip>
    )
  }
  return (
    <>
      {count('all', <Layers size={13} aria-hidden />)}
      {count('needs_you', <StatusIcon status="needs_you" />, ' awaiting you')}
      {count('working', <StatusIcon status="working" />, ' working')}
      {count('recent', <StatusIcon status="ready_to_review" />, ' with new output')}
    </>
  )
}
