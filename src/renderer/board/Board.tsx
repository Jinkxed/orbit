import type { SessionExtensions } from '../plugins/SessionExtensions'
import { History, ListTodo } from 'lucide-react'
import { HoverTooltip, Text } from '@orbit/design-system'
import { type MouseEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { arrangeBoard, EMPTY_LAYOUT, groupCardKey, steadyOrder } from '../../shared/board'
import type { BoardCard } from '../../shared/board'
import type { SessionFamily } from '../../shared/outside'
import type { BoardGroup, BoardLayout, OrbitBridge, OutsideRow } from '../../shared/types'
import { BOARD_COLUMNS, placementLook } from './look'
import { SettingsError } from '../settings/HousekeepingPicker'
import { useAction } from '../state/useAction'
import { useDot } from '../state/useDot'
import { useFocusFlash } from '../state/useFocusFlash'
import { useSettingsChoice } from '../state/useSettingsChoice'
import styles from './Board.module.css'
import type { SideVisits } from './sideVisits'
import { GroupCard } from './GroupCard'
import { AgentFilters, type HostFilterState, matchesHost, useHostFilter } from './HostFilter'
import { FoldToggle, SessionCard, type SessionCardProps } from './SessionCard'
import { ColumnHead, ColumnIcon, FoldButton, FoldedColumn, type ApproveAction } from './status'
import { PreviousWork, PreviousPosition } from './PreviousWork'
import { useCardDrag } from './useCardDrag'
import type { OnMarked } from './useFamilyDone'
import { cardSelector, partitionCards, recentSection } from './boardCards'
import { useVictoryLap, type VictoryLap } from './useVictoryLap'

export interface BoardProps {
  /**
   * Sessions (started outside Orbit, or runs Orbit drives) as sessionFamilies folds them, kept by the layout's pins; each
   * card is tracked in its column.
   */
  families?: SessionFamily[]
  /** Opens an outside session in the app it lives in. */
  onOpenOutside?(id: string): Promise<unknown>
  /** Marks a session done (to Previous work, or Recent while pinned), or not done. */
  onSetRowDone?(row: OutsideRow, done: boolean, onMarked?: OnMarked): Promise<unknown>
  /** A successful Done action that brought the user back from a thread. */
  victoryLap?: VictoryLap
  /** Renames a session; without it a session card offers no Rename. */
  onRenameRow?(row: OutsideRow, title: string): Promise<unknown>
  /** Opens a session's thread inside Orbit (an outside session or a run Orbit drives). */
  onViewSession?(row: OutsideRow): void
  onApprove?: ApproveAction
  sessionExtensions?: SessionExtensions
  /** Shows a card's shift run on the Shifts tab; without it a card shows no shift line. */
  onViewShift?(shiftRunId: string): void
  /** Previous work folded to a strip (usePreviousFold, kept by the shell so a return to the board neither re-reads
   * nor flashes). Without it the column cannot fold. */
  fold?: PreviousFold
  /** The shell keeps the drawer selection when opening a task and returning to Home. */
  tasks?: { selected: boolean; select(value: boolean): void; count: number; content: ReactNode }
  /** The order each host filter last showed its cards in (useBoardOrder, kept by the shell so it outlives the board).
   * Without it the board keeps its own, lost when it unmounts. */
  order?: BoardOrder
  previousPosition?: PreviousPosition
  sideVisits?: SideVisits
  /** Chad's groups and pins (board.layout). */
  layout?: BoardLayout
  /** Grouping and pinning (the bridge's board actions). */
  board?: BoardActions
  /**
   * A group card to bring into view and flash briefly (its pinned tab was clicked), shown first when the host filter or
   * a folded Previous work hides it; a new focus object does it again.
   */
  focus?: BoardFocus | null
  /** The focus was handled, so a later return to the board does not repeat it. */
  onFocused?(): void
  now?: number
  /**
   * The host filter (useHostFilter), kept by the shell so Sites and search share it; drawn at the columns' top right.
   * Without it the board keeps its own.
   */
  hostFilter?: HostFilterState
}

export interface BoardFocus {
  cardKey: string
}

/** The board's writes to Chad's groups and pins (OrbitBridge['board']); each resolves or rejects to the card or drop. */
export interface BoardActions {
  /** Makes a group of session cards; resolves to it, so its label opens for editing. */
  group(cardKeys: string[], label: string): Promise<BoardGroup | void>
  /** Adds a session card to a group, moving it out of its old one. */
  join(cardKey: string, groupId: string): Promise<unknown>
  /** Takes a session card out of its group. */
  leave(cardKey: string): Promise<unknown>
  rename(groupId: string, label: string): Promise<unknown>
  ungroup(groupId: string): Promise<unknown>
  /** Pins or unpins a session or group card by its key. */
  pin(cardKey: string, pinned: boolean): Promise<unknown>
}

const ignore = async () => {}
const noop = () => {}
const NO_FAMILIES: SessionFamily[] = []
const NO_BOARD: BoardActions = { group: ignore, join: ignore, leave: ignore, rename: ignore, ungroup: ignore, pin: ignore }

const FOLD_KEY = 'ui.board.previousCollapsed'
const readFold = async (settings: OrbitBridge['settings']) => (await settings.get(FOLD_KEY)) === '1'

export interface PreviousFold {
  collapsed: boolean
  onChange(collapsed: boolean): void
  /** Why the last fold or unfold could not be saved; the column is back as it was. */
  error: string | null
}

/**
 * Previous work is the least pressing column and often the longest, so Chad can fold it to a strip at the left. The
 * choice is a per-viewer preference in settings, defaulting to expanded.
 */
export function usePreviousFold(settings: OrbitBridge['settings']): PreviousFold {
  const { value, write, error } = useSettingsChoice(settings, false, readFold)
  return { collapsed: value, onChange: (next) => write(next, [[FOLD_KEY, next ? '1' : '0']]), error }
}

/** The order a board last showed its cards in, per ownership and host combination, for steadyOrder. */
export type BoardOrder = Map<string, BoardCard[]>

/** A BoardOrder that lasts as long as the component holding it. */
export const useBoardOrder = (): BoardOrder => useState<BoardOrder>(() => new Map())[0]

/**
 * Previous work, Recent · Idle, Working and Needs you: every session Orbit tracks, placed by time and by what it waits
 * on (arrangeBoard). After the assistant, Recent shows unread results above pins and folded viewed work.
 * Working and Needs you keep their places (steadyOrder). A side session sits on the
 * card of the session that started it, not on a card of its own; sessions Chad grouped sit on their group's card, in
 * its most pressing member's column. Dragging one session card onto another groups them.
 */
export function Board({
  families = NO_FAMILIES,
  onOpenOutside = ignore,
  onSetRowDone = ignore,
  victoryLap,
  onRenameRow,
  onViewSession = noop,
  onApprove,
  sessionExtensions,
  onViewShift,
  fold,
  tasks,
  order,
  previousPosition,
  sideVisits,
  layout = EMPTY_LAYOUT,
  board = NO_BOARD,
  focus = null,
  onFocused = noop,
  now = Date.now(),
  hostFilter,
}: BoardProps) {
  const pageRef = useRef<HTMLDivElement>(null)
  const previousFolded = fold?.collapsed === true
  const [position] = useState(() => previousPosition ?? new PreviousPosition())
  const otherDrawer = previousFolded || !!tasks?.selected
  useLayoutEffect(() => {
    const root = pageRef.current?.parentElement
    if (!root || !otherDrawer) return
    root.scrollTop = position.otherScroll
    return () => { position.otherScroll = root.scrollTop }
  }, [position, otherDrawer])
  // A click chooses whether to transfer focus. On rollback, follow focus only if its drawer disappears.
  const foldButton = useRef<HTMLButtonElement | null>(null)
  const refocus = useRef<boolean | null>(null)
  const foldRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) {
      const drawer = foldButton.current?.closest(`.${styles.folded}, .${styles.column}`)
      refocus.current ??= drawer?.contains(document.activeElement) ?? false
    } else {
      if (refocus.current) button.focus()
      refocus.current = null
    }
    foldButton.current = button
  }, [])
  const toggleFold = (event: MouseEvent<HTMLButtonElement>, showTasks = false) => {
    refocus.current = event.detail === 0
    if (previousFolded) tasks?.select(showTasks)
    fold?.onChange(!previousFolded)
  }
  // Filter whole families before grouping, using the same ownership mark as the session card.
  const ownHostFilter = useHostFilter()
  const filters = hostFilter ?? ownHostFilter
  const { host, setHost, managed, setManagedOnly } = filters
  const filtered = managed || host !== null
  const orderKey = (managed ? 'managed:' : '') + (host ?? 'all')
  // Drops: one at a time, their error shown over the columns.
  const { run, error } = useAction()
  // The group a drop just made, until its label field closes.
  const [naming, setNaming] = useState<string | null>(null)
  const drag = useCardDrag({ layout, group: board.group, join: board.join, leave: board.leave, run, onGrouped: (g) => setNaming(g.id) })
  // The dot is read over a socket; while that is down (polled every minute instead), its card says so. Read once here.
  const dot = useDot().status
  const dotPolling = dot?.state === 'ready' && dot.live === false
  // Recomputed as its inputs change (the shell's families and now move at least every minute, so cards age into their
  // next column), not on a drag's renders, and held to the order this filter last showed (steadyOrder) so a working
  // column does not reshuffle on every tool call. The host filter picks sessions before they are grouped, so a group
  // lists (and is placed by) its matching members only.
  const ownOrder = useBoardOrder()
  const shown = order ?? ownOrder
  const { cards, arriving } = useMemo(() => {
    // Search and pins can open a session outside the filter. Pick up its
    // family and group during the existing filter pass for a possible fallback.
    const arriving: SessionFamily[] = []
    const group = filtered && victoryLap && victoryLap.target !== victoryLap.key
      ? layout.groups.find((g) => groupCardKey(g.id) === victoryLap.target)?.id
      : undefined
    const visible = !filtered ? families : families.filter((f) => {
      if (victoryLap && (f.row.id === victoryLap.id || f.row.cardKey === victoryLap.key ||
        (group !== undefined && layout.groupOf[f.row.cardKey] === group))) arriving.push(f)
      return (!managed || f.row.startedByManagedAgent) && matchesHost(host, f.row.provider)
    })
    return { cards: steadyOrder(shown.get(orderKey) ?? [], arrangeBoard(visible, layout)), arriving }
  }, [families, layout, host, managed, filtered, orderKey, shown, victoryLap])
  const index = useMemo(() => partitionCards(cards), [cards])
  const [viewedOpen, setViewedOpen] = useState(false)
  const { Unread, Pinned, Viewed } = index.recent
  // Keep cards direct children of their column for drag targets and Done animations.
  const recentRows = useMemo(() => {
    const rows: (BoardCard | keyof typeof index.recent)[] = [...index.columns.recent]
    if (Unread.length && (rows.length || Pinned.length || Viewed.length)) rows.push('Unread')
    rows.push(...Unread)
    if (Pinned.length) rows.push('Pinned', ...Pinned)
    if (Viewed.length) {
      rows.push('Viewed')
      if (viewedOpen) rows.push(...Viewed)
    }
    return rows
  }, [index, viewedOpen])
  const prepareLap = useVictoryLap(pageRef, families, index, layout, victoryLap, arriving)
  // Session rows survive incremental refreshes. Their callbacks can change even then
  // (marking done, for example, consults the current families). Share one set of dispatchers.
  const actions = {
    onView: onViewSession, onOpen: onOpenOutside,
    onSetDone: (row: OutsideRow, done: boolean) => onSetRowDone(row, done, prepareLap(row, done)),
    onPin: board.pin,
    onRename: onRenameRow, onApprove, onViewShift,
  }
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions })
  const handlers = useMemo(() => ({
    onView: (row) => latest.current.onView(row),
    onOpen: (id) => latest.current.onOpen(id),
    onSetDone: (row, done) => latest.current.onSetDone(row, done),
    onPin: (key, pinned) => latest.current.onPin(key, pinned),
    onRename: (row, title) => latest.current.onRename!(row, title),
    onApprove: (approval) => latest.current.onApprove!(approval),
    onViewShift: (id) => latest.current.onViewShift!(id),
  }) satisfies Partial<SessionCardProps>, [])
  useEffect(() => void shown.set(orderKey, cards), [shown, orderKey, cards])
  // A focused card hidden by the host filter or a folded Previous work is shown first. A card the filter shows sits where
  // the filtered board puts it (a group by its matching members only), so its column unfolds and the filter stays; a
  // card the filter hides brings back every host, and then sits where the whole board puts it. The flash waits until its
  // card is on the page; a card no longer on the board at all is let go quietly.
  const focused = focus && index.byKey.get(focus.cardKey)
  const reveal = focused ?? (naming ? index.byKey.get(groupCardKey(naming)) : undefined)
  // The intent outlives filter changes. Release the extra page after Home scrolls.
  const [arrived, setArrived] = useState<VictoryLap>()
  const completion = victoryLap && victoryLap !== arrived ? index.byId.get(victoryLap.id) : undefined
  const releaseCompletion = useCallback(() => setArrived(victoryLap), [victoryLap])
  const inViewed = reveal && recentSection(reveal) === 'Viewed'
  useLayoutEffect(() => {
    if (inViewed) setViewedOpen(true)
  }, [inViewed, focus, naming])
  const focusShown = !!focused && (!inViewed || viewedOpen) && !(focused.column === 'previous' && (previousFolded || tasks?.selected))
  useEffect(() => {
    if (!focus || focusShown) return
    const card = focused ?? (!filtered ? undefined : arrangeBoard(families, layout).find((c) => c.key === focus.cardKey))
    if (!card) return onFocused()
    if (!focused) {
      if (host) setHost(null)
      if (managed) setManagedOnly(false)
    }
    if (card.column === 'previous') {
      if (tasks?.selected) tasks.select(false)
      if (previousFolded) fold?.onChange(false)
    }
  }, [focus]) // eslint-disable-line react-hooks/exhaustive-deps
  // An unfold that could not be saved leaves the card folded away: the focus is let go, so no later unfold flashes it.
  useEffect(() => {
    if (focus && !focusShown && fold?.error) onFocused()
  }, [fold?.error]) // eslint-disable-line react-hooks/exhaustive-deps
  useFocusFlash(pageRef, cardSelector, focusShown ? focus : null, onFocused)
  function renderCard(c: BoardCard | keyof typeof index.recent) {
    if (typeof c === 'string') {
      const title = `${c} ${index.recent[c].length}`
      return (
        <li key={c} role="presentation" className={styles.section}>
          {c === 'Viewed' ? (
            <FoldToggle open={viewedOpen} onToggle={() => setViewedOpen(!viewedOpen)}>{title}</FoldToggle>
          ) : <h3>{title}</h3>}
        </li>
      )
    }
    if (c.kind === 'group') {
      const target = drag.group(c.group)
      return (
        <GroupCard
          key={c.key}
          card={c}
          sideVisits={sideVisits}
          now={now}
          naming={naming === c.group.id}
          onNamed={() => setNaming(null)}
          board={board}
          onView={onViewSession}
          onApprove={onApprove}
          sessionExtensions={sessionExtensions}
          onOpen={onOpenOutside}
          onSetDone={handlers.onSetDone}
          dropProps={target.props}
          dropActive={target.active}
          memberDrag={drag.source}
        />
      )
    }
    const { row, children, waitingOn, ownPlacement } = c.family
    // The dot's card (it leads its column) is on its own: it never drags into a group, and nothing
    // groups onto it.
    const target = c.lead ? null : drag.item(row)
    return (
      <SessionCard
        key={c.key}
        row={row}
        sideSessions={children}
        sideVisits={sideVisits}
        waitingOn={waitingOn}
        column={c.column}
        reason={c.reason}
        unseen={c.unseen}
        done={ownPlacement.done}
        cardDone={c.done}
        activeAt={new Date(c.at).toISOString()}
        ownPlacement={ownPlacement}
        background={c.background}
        jobs={c.jobs}
        now={now}
        {...handlers}
        onApprove={onApprove && handlers.onApprove}
        onViewShift={onViewShift && handlers.onViewShift}
        onRename={onRenameRow && handlers.onRename}
        sessionExtensions={sessionExtensions}
        pinned={c.pinned}
        // A session card on the board is in no group: grouped sessions sit on their group's card.
        dragProps={target ? { ...drag.source(row), ...target.props } : undefined}
        dropActive={target?.active}
        polling={dotPolling && c.lead}
      />
    )
  }

  return (
    <div ref={pageRef} className={styles.page} data-home-board="">
      {fold?.error && <SettingsError error={fold.error} />}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      <div className={styles.board} style={{ gridTemplateColumns: BOARD_COLUMNS.map((c) => (c.column === 'previous' && previousFolded ? 'auto' : 'minmax(200px, 1fr)')).join(' ') }}>
        {BOARD_COLUMNS.map((col, i) => {
          const inColumn = index.columns[col.column]
          const previous = col.column === 'previous'
          const drawer = previous ? tasks : undefined
          const label = drawer?.selected ? 'Tasks' : col.label
          if (previous && previousFolded) {
            return (
              <div key={col.column} className={styles.folded}>
                <FoldedColumn icon={<ColumnIcon column="previous" />} label={col.label} count={inColumn.length}
                  buttonRef={drawer?.selected ? undefined : foldRef} onExpand={toggleFold} />
                {drawer && <FoldedColumn icon={<ListTodo size={14} aria-hidden />} label="Tasks" count={drawer.count}
                  buttonRef={drawer.selected ? foldRef : undefined} onExpand={(event) => toggleFold(event, true)} />}
              </div>
            )
          }
          const space = drag.section(col.column)
          const listProps = { ...space.props, className: [styles.cards, space.active ? styles.dropSpace : ''].filter(Boolean).join(' ') }
          const action =
            i === BOARD_COLUMNS.length - 1 ? (
              <AgentFilters {...filters} />
            ) : fold && previous ? (
              <FoldButton label={`Collapse ${label}`} buttonRef={foldRef} onClick={toggleFold} />
            ) : undefined
          return (
            <section key={col.column} aria-label={label} className={styles.column}>
              {drawer ? (
                <div className={`${styles.columnHead} ${styles.drawerHead}`}>
                  <div role="group" data-drawer-switch="" aria-label="Home drawer" className={styles.switcher}>
                    <DrawerChoice label={col.label} icon={<History size={14} />} count={inColumn.length}
                      selected={!drawer.selected} onClick={() => drawer.select(false)} />
                    <DrawerChoice label="Tasks" icon={<ListTodo size={14} />} count={drawer.count}
                      selected={drawer.selected} onClick={() => drawer.select(true)} />
                  </div>
                  {action}
                </div>
              ) : (
                <ColumnHead
                  icon={<ColumnIcon column={col.column} spin={inColumn.some((c) => placementLook(c).spin)} />}
                  label={col.label}
                  count={col.column === 'recent' ? index.recentCount : inColumn.length}
                  action={action}
                />
              )}
              {drawer?.selected ? drawer.content : previous ? (
                <PreviousWork key={orderKey} listProps={listProps} filter={orderKey} visit={position} cards={inColumn}
                  releaseCompletion={releaseCompletion}
                  completion={completion?.column === 'previous' && completion.done ? completion : undefined}
                  target={reveal?.column === 'previous' ? reveal : undefined}>
                  {renderCard}
                </PreviousWork>
              ) : (
                <ul {...listProps} data-board-column={col.column}>
                  {(col.column === 'recent' ? recentRows : inColumn).map(renderCard)}
                </ul>
              )}
            </section>
          )
        })}
      </div>
    </div>
  )
}

function DrawerChoice({ label, icon, count, selected, onClick }: {
  label: string
  icon: ReactNode
  count: number
  selected: boolean
  onClick(): void
}) {
  const countId = useId()
  return (
    <HoverTooltip content={label} focusable={false}>
      <button type="button" aria-label={`Show ${label}`} aria-describedby={selected ? countId : undefined} aria-pressed={selected} onClick={onClick}>
        {icon}
        <span>{label}</span>
        {selected && <span id={countId}>{count}</span>}
      </button>
    </HoverTooltip>
  )
}
