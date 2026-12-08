import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { PanelLeftClose } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { arrangeBoard, EMPTY_LAYOUT, steadyOrder } from '../../shared/board'
import type { BoardCard } from '../../shared/board'
import type { SessionFamily } from '../../shared/outside'
import type { BoardGroup, BoardLayout, Goal, NewGoal, OrbitBridge, OutsideRow, Provider } from '../../shared/types'
import { GeneratedLine } from '../goal/Generated'
import { GoalDialog } from '../goal/GoalDialog'
import { BOARD_COLUMNS, GoalGlyph, placementLook } from '../goal/look'
import { SettingsError } from '../HousekeepingPicker'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { useAction } from '../state/useAction'
import { useDot } from '../state/useDot'
import { useFocusFlash } from '../state/useFocusFlash'
import { useSettingsChoice } from '../state/useSettingsChoice'
import styles from './Board.module.css'
import { folderName } from './folders'
import { GroupCard } from './GroupCard'
import { HostFilter, type HostFilterState, matchesHost, useHostFilter } from './HostFilter'
import { SessionCard } from './SessionCard'
import { CardIcon, ColumnHead, ColumnIcon, DoneCheck, FoldedColumn, PinButton, ReasonTag } from './status'
import { useCardDrag } from './useCardDrag'

export interface BoardProps {
  goals: Goal[]
  /** Opens the goal's tab, reopening it when it was closed. */
  onOpen(id: string): void
  /** Marks a goal done (to Previous work), or reopens it. */
  onMarkDone?(id: string): void
  onReopen?(id: string): void
  /**
   * Sessions with no goal (started outside Orbit, or goal-less runs Orbit drives) as sessionFamilies folds them, kept by
   * the layout's pins; each card is tracked in its column.
   */
  families?: SessionFamily[]
  /** Files a session under a goal. */
  onFileRow?(row: OutsideRow, goalId: string): Promise<unknown>
  /** Creates a goal for an outside session, staying on the board. */
  onCreateGoalForOutside?(input: NewGoal): Promise<Goal>
  /** Opens an outside session in the app it lives in. */
  onOpenOutside?(id: string): Promise<unknown>
  /** Marks a session done (to Previous work), or not done. */
  onSetRowDone?(row: OutsideRow, done: boolean): Promise<unknown>
  /** Renames a session; without it a session card offers no Rename. */
  onRenameRow?(row: OutsideRow, title: string): Promise<unknown>
  /** Opens a session's thread inside Orbit (an outside session or a goal-less run). */
  onViewSession?(row: OutsideRow): void
  /** Previous work folded to a strip (usePreviousFold, kept by the shell so a return to the board neither re-reads
   * nor flashes). Without it the column cannot fold. */
  fold?: PreviousFold
  /** The order each host filter last showed its cards in (useBoardOrder, kept by the shell so it outlives the board).
   * Without it the board keeps its own, lost when it unmounts. */
  order?: BoardOrder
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
   * The host filter (useHostFilter, kept by the shell, which draws it beside search so the board spends no row on it).
   * Without it the board keeps its own and draws it above the columns.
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
  /** Pins or unpins a goal, session or group card by its key. */
  pin(cardKey: string, pinned: boolean): Promise<unknown>
}

const ignore = async () => {}
const noop = () => {}
const NO_FAMILIES: SessionFamily[] = []
const NO_BOARD: BoardActions = { group: ignore, join: ignore, leave: ignore, rename: ignore, ungroup: ignore, pin: ignore }
const cardSelector = (focus: BoardFocus) => `[data-card-key="${CSS.escape(focus.cardKey)}"]`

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

/** The order a board last showed its cards in, per host filter (null for every host), for steadyOrder. */
export type BoardOrder = Map<Provider | null, BoardCard[]>

/** A BoardOrder that lasts as long as the component holding it. */
export const useBoardOrder = (): BoardOrder => useState<BoardOrder>(() => new Map())[0]

/**
 * Previous work, Recent · Idle, Working and Needs you: every goal and every session Orbit tracks without a goal, placed
 * by time and by what it waits on (arrangeBoard), pinned cards first and then newest first in each column, each card
 * keeping its place while it stays in its column (steadyOrder). A side session sits on the card of the session that
 * started it, not on a card of its own; sessions Chad grouped sit on their group's card, in its most pressing member's
 * column. Nothing moves because Chad clicked it; a session card dragged onto another groups the two.
 */
export function Board({
  goals,
  onOpen,
  onMarkDone = noop,
  onReopen = noop,
  families = NO_FAMILIES,
  onFileRow = ignore,
  onCreateGoalForOutside,
  onOpenOutside = ignore,
  onSetRowDone = ignore,
  onRenameRow,
  onViewSession = noop,
  fold,
  order,
  layout = EMPTY_LAYOUT,
  board = NO_BOARD,
  focus = null,
  onFocused = noop,
  now = Date.now(),
  hostFilter,
}: BoardProps) {
  const pageRef = useRef<HTMLDivElement>(null)
  const previousFolded = fold?.collapsed === true
  // After Chad folds or unfolds, the control that replaces the one he pressed takes the keyboard, so focus is not lost.
  const [refocus, setRefocus] = useState(false)
  const setFolded = (next: boolean) => {
    setRefocus(true)
    fold?.onChange(next)
  }
  // The session a new goal is being made for, from its card's "New goal…".
  const [making, setMaking] = useState<OutsideRow | null>(null)
  // The goal already made for that session: a retry after a failed filing files under it instead of making another.
  const [made, setMade] = useState<{ sessionId: string; goal: Goal } | null>(null)
  // Show only one host's work: sessions by their provider, goals by the providers their runs used.
  const ownHostFilter = useHostFilter()
  const [host, setHost] = hostFilter ?? ownHostFilter
  // Drops and goal pins: one at a time, their error shown over the columns.
  const { run, error } = useAction()
  // The group a drop just made, until its label field closes.
  const [naming, setNaming] = useState<string | null>(null)
  const drag = useCardDrag({ group: board.group, join: board.join, leave: board.leave, run, onGrouped: (g) => setNaming(g.id) })
  // The dot is read over a socket; while that is down (polled every minute instead), its card says so. Read once here.
  const dot = useDot().status
  const dotPolling = dot?.state === 'ready' && dot.live === false
  // Recomputed as its inputs change (the shell's families and now move at least every minute, so cards age into their
  // next column), not on a drag's renders, and held to the order this filter last showed (steadyOrder) so a working
  // column does not reshuffle on every tool call. The host filter picks sessions before they are grouped, so a group
  // lists (and is placed by) its matching members only.
  const ownOrder = useBoardOrder()
  const shown = order ?? ownOrder
  const cards = useMemo(
    () =>
      steadyOrder(
        shown.get(host) ?? [],
        arrangeBoard(
          host === null ? goals : goals.filter((g) => g.providers.some((p) => matchesHost(host, p))),
          host === null ? families : families.filter((f) => matchesHost(host, f.row.provider)),
          layout,
          now,
        ),
      ),
    [goals, families, layout, now, host, shown],
  )
  useEffect(() => void shown.set(host, cards), [shown, host, cards])
  // A focused card hidden by the host filter or a folded Previous work is shown first. A card the filter shows sits where
  // the filtered board puts it (a group by its matching members only), so its column unfolds and the filter stays; a
  // card the filter hides brings back every host, and then sits where the whole board puts it. The flash waits until its
  // card is on the page; a card no longer on the board at all is let go quietly.
  const focusShown = focus !== null && cards.some((c) => c.key === focus.cardKey && !(c.column === 'previous' && previousFolded))
  useEffect(() => {
    if (!focus || focusShown) return
    const shown = cards.find((c) => c.key === focus.cardKey)
    const card = shown ?? (host === null ? undefined : arrangeBoard(goals, families, layout, now).find((c) => c.key === focus.cardKey))
    if (!card) return onFocused()
    if (!shown) setHost(null)
    if (card.column === 'previous' && previousFolded) fold?.onChange(false)
  }, [focus]) // eslint-disable-line react-hooks/exhaustive-deps
  // An unfold that could not be saved leaves the card folded away: the focus is let go, so no later unfold flashes it.
  useEffect(() => {
    if (focus && !focusShown && fold?.error) onFocused()
  }, [fold?.error]) // eslint-disable-line react-hooks/exhaustive-deps
  useFocusFlash(pageRef, cardSelector, focusShown ? focus : null, onFocused)
  return (
    <div ref={pageRef} className={styles.page}>
      {!hostFilter && (
        <div className={styles.toolbar}>
          <HostFilter host={host} onChange={setHost} />
        </div>
      )}
      {fold?.error && <SettingsError error={fold.error} />}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      <div className={styles.board} style={{ gridTemplateColumns: BOARD_COLUMNS.map((c) => (c.column === 'previous' && previousFolded ? 'auto' : 'minmax(200px, 1fr)')).join(' ') }}>
        {BOARD_COLUMNS.map((col) => {
          const inColumn = cards.filter((c) => c.column === col.column)
          if (col.column === 'previous' && previousFolded)
            return (
              <FoldedColumn key={col.column} column={col.column} label={col.label} count={inColumn.length} autoFocus={refocus} onExpand={() => setFolded(false)} />
            )
          const collapse = `Collapse ${col.label}`
          const space = drag.target({ kind: 'column', column: col.column })
          return (
            <section key={col.column} aria-label={col.label} className={styles.column}>
              <ColumnHead
                icon={<ColumnIcon column={col.column} spin={inColumn.some((c) => placementLook(c).spin)} />}
                label={col.label}
                count={inColumn.length}
                action={
                  fold &&
                  col.column === 'previous' && (
                    <HoverTooltip content={collapse} focusable={false}>
                      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<PanelLeftClose />} aria-label={collapse} aria-expanded autoFocus={refocus} onClick={() => setFolded(true)} />
                    </HoverTooltip>
                  )
                }
              />
              <ul {...space.props} className={[styles.cards, space.active ? styles.dropSpace : ''].filter(Boolean).join(' ')}>
                {inColumn.map((c) => {
                  if (c.kind === 'group') {
                    const target = drag.target({ kind: 'group', groupId: c.group.id })
                    return (
                      <GroupCard
                        key={c.key}
                        card={c}
                        now={now}
                        naming={naming === c.group.id}
                        onNamed={() => setNaming(null)}
                        board={board}
                        onView={onViewSession}
                        onOpen={onOpenOutside}
                        onSetDone={onSetRowDone}
                        dropProps={target.props}
                        dropActive={target.active}
                        memberDrag={(row) => drag.source(row, c.group.id)}
                      />
                    )
                  }
                  if (c.kind === 'session') {
                    const { row, children, waitingOn, ownDone } = c.family
                    const target = drag.target({ kind: 'session', row })
                    return (
                      <SessionCard
                        key={c.key}
                        row={row}
                        sideSessions={children}
                        waitingOn={waitingOn}
                        column={c.column}
                        reason={c.reason}
                        unseen={c.unseen}
                        done={ownDone}
                        activeAt={new Date(c.at).toISOString()}
                        goals={goals}
                        ownPlacement={c.family.ownPlacement}
                        background={c.background}
                        jobs={c.jobs}
                        now={now}
                        onView={onViewSession}
                        onFile={onFileRow}
                        onNewGoal={setMaking}
                        onOpen={onOpenOutside}
                        onSetDone={onSetRowDone}
                        onRename={onRenameRow}
                        pinned={c.pinned}
                        onPin={board.pin}
                        // A session card on the board is in no group: grouped sessions sit on their group's card.
                        dragProps={{ ...drag.source(row, null), ...target.props }}
                        dropActive={target.active}
                        polling={dotPolling && PROVIDER_TRAITS[row.provider].oneConversation}
                      />
                    )
                  }
                  return (
                    <li key={c.key} className={styles.card} style={{ '--card-status': col.color } as CSSProperties}>
                      <button type="button" className={styles.open} aria-label={`Open ${c.goal.title}`} onClick={() => onOpen(c.goal.id)}>
                        <span className={styles.cardTitle}>
                          <CardIcon column={c.column} unseen={c.unseen} background={c.background} jobs={c.jobs} />
                          <GoalGlyph icon={c.goal.icon} color={c.goal.color} />
                          <Text variant="body-emphasis-sm" as="span" className={styles.titleLine} title={c.goal.title}>
                            {c.goal.title}
                          </Text>
                        </span>
                        {c.goal.summary && (
                          <Text variant="body-sm" tone="secondary" as="span">
                            {c.goal.summary}
                          </Text>
                        )}
                        {c.goal.updateLine && <GeneratedLine text={c.goal.updateLine} />}
                      </button>
                      <div className={styles.goalActions}>
                        <ReasonTag reason={c.reason} className={styles.goalReason} />
                        <PinButton title={c.goal.title} pinned={c.pinned} onToggle={() => void run(() => board.pin(c.key, !c.pinned))} />
                        <DoneCheck
                          title={c.goal.title}
                          done={c.done}
                          onToggle={() => (c.done ? onReopen(c.goal.id) : onMarkDone(c.goal.id))}
                        />
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
      {onCreateGoalForOutside && (
        <GoalDialog
          open={making !== null}
          defaultTitle={making?.folder ? folderName(making.folder) : undefined}
          onOpenChange={(open) => !open && setMaking(null)}
          onSubmit={async (input) => {
            if (!making) return
            const goal = made?.sessionId === making.id ? made.goal : await onCreateGoalForOutside(input)
            setMade({ sessionId: making.id, goal })
            await onFileRow(making, goal.id)
          }}
        />
      )}
    </div>
  )
}
