import { Text, TooltipButton, useHoverTooltip, VerticalTabs, VisuallyHidden } from '@orbit/design-system'
import { House, ListTodo, type LucideIcon } from 'lucide-react'
import type { LinearTicket } from '../../shared/tickets'
import { TicketMark } from '../board/TicketChip'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import type { Goal, GoalPatch, GoalStatus, NewGoal } from '../../shared/types'
import { GoalDialog } from '../goal/GoalDialog'
import { GoalGlyph, STATUS_LABEL } from '../goal/look'
import styles from './GoalTabs.module.css'
import { BOARD, FOR_YOU, viewFromKey, viewKey } from '../views'
import type { Layout, NavLabels, View, ViewIntent } from '../views'
import { NewMenu } from './NewMenu'
import { moveTo } from './moveTo'
import { TabMenu } from './TabMenu'

export interface GoalTabsProps {
  goals: Goal[]
  /** What is showing: the board, Tasks or a goal; null lights no tab (Settings covers the view). */
  view: View | null
  layout: Layout
  /** Names on the tabs, or only their icons; the name is still each tab's accessible name and tooltip. */
  labels?: NavLabels
  /** Picks a view; "New Todo" picks Tasks with the intent to focus its quick add. */
  onSelect(view: View, intent?: ViewIntent): void
  /** Open todos due today or earlier; shown on the Tasks tab only when above zero. */
  forYouCount?: number
  /** Every goal id in its new tab order. */
  onReorder(orderedIds: string[]): void
  onClose(id: string): void
  onCreate(input: NewGoal): void | Promise<void>
  onUpdate(id: string, patch: GoalPatch): void | Promise<void>
  /** Controls at the end of the strip, or the foot of the rail. */
  controls?: ReactNode
  /**
   * Beside the plus, on the side where it cannot push the plus: left of it at the strip's right-aligned end, right of it
   * at the start of the rail's head. The icon rail is one button wide, so there it heads the rail's foot instead, where
   * appearing moves nothing.
   */
  besidePlus?: ReactNode
  /** The open session's title, centered in the top strip while its thread shows; the rail shows none. */
  title?: string
  /** The Linear tickets that session created, shown read only before its title. */
  titleTickets?: LinearTicket[]
}

/** The two tabs before the goals: the board, and Tasks' todos. */
const HOME = { name: 'Home', Icon: House }
const TASKS = { name: 'Tasks', Icon: ListTodo }

/** A short status for a tab; Ready says nothing worth a glance. */
function shortStatus(status: GoalStatus): string | null {
  return status === 'ready' ? null : STATUS_LABEL[status]
}

/** A goal tab's tooltip where its dot does not have one: its title, and the status the dot shows in color. */
export const goalTip = (goal: Goal) => [goal.title, shortStatus(goal.status)].filter(Boolean).join(' · ')

/** The goal tabs as a top strip or a left rail. Same order, selection and menu in both. */
export function GoalTabs({
  goals,
  view,
  layout,
  labels = 'text',
  onSelect,
  forYouCount = 0,
  onReorder,
  onClose,
  onCreate,
  onUpdate,
  controls,
  besidePlus,
  title,
  titleTickets,
}: GoalTabsProps) {
  const sorted = useMemo(() => [...goals].sort((a, b) => a.tabPosition - b.tabPosition), [goals])
  const open = sorted.filter((g) => g.tabOpen)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [dialog, setDialog] = useState<{ mode: 'new' } | { mode: 'edit'; goal: Goal } | null>(null)
  const dragId = useRef<string | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])

  /** Puts `id` at open-tab index `to`; closed goals keep their place after the open ones. */
  const move = (id: string, to: number) => {
    onReorder([...moveTo(open.map((g) => g.id), id, to), ...sorted.filter((g) => !g.tabOpen).map((g) => g.id)])
  }

  // Tabs are found by data-value (the view key), so one set of handlers serves the strip and VerticalTabs. Only
  // goal tabs drag, reorder, close or open the menu.
  const goalIdAt = (target: EventTarget): string | null => {
    const at = viewFromKey((target as Element).closest?.('[role="tab"]')?.getAttribute('data-value'))
    return at.kind === 'goal' ? at.id : null
  }

  const handlers = {
    onContextMenu: (e: MouseEvent) => {
      const id = goalIdAt(e.target)
      if (!id) return
      e.preventDefault()
      const tab = (e.target as Element).closest('[role="tab"]')!.getBoundingClientRect()
      // A keyboard-opened menu has no pointer position; it opens under the tab.
      const fromKeyboard = e.clientX === 0 && e.clientY === 0
      setMenu({ id, x: fromKeyboard ? tab.left : e.clientX, y: fromKeyboard ? tab.bottom : e.clientY })
    },
    onDragStart: (e: DragEvent) => {
      dragId.current = goalIdAt(e.target)
      if (dragId.current) e.dataTransfer.effectAllowed = 'move'
    },
    onDragOver: (e: DragEvent) => {
      if (dragId.current && goalIdAt(e.target)) e.preventDefault()
    },
    onDrop: (e: DragEvent) => {
      const target = goalIdAt(e.target)
      const from = dragId.current
      dragId.current = null
      if (!from || !target || from === target) return
      e.preventDefault()
      move(from, open.findIndex((g) => g.id === target))
    },
  }

  const menuGoal = menu ? open.find((g) => g.id === menu.id) : undefined
  const menuIndex = menuGoal ? open.indexOf(menuGoal) : -1
  const [earlier, later] = layout === 'top' ? ['Move left', 'Move right'] : ['Move up', 'Move down']

  const newMenu = (
    <NewMenu
      align={layout === 'top' ? 'right' : 'left'}
      onNewGoal={() => setDialog({ mode: 'new' })}
      onNewTodo={() => onSelect(FOR_YOU, { focus: 'quickAdd' })}
    />
  )

  const current = view ? viewKey(view) : ''
  const iconOnly = labels === 'icons'
  /** A tab's tooltip: its name, needed only when the name does not show. */
  const tip = (name: string) => (iconOnly ? name : undefined)
  return (
    <>
      {layout === 'top' ? (
        <div className={styles.strip} data-titled={title ? '' : undefined} data-labels={labels}>
          <TopTabs
            goals={open}
            current={current}
            forYouCount={forYouCount}
            iconOnly={iconOnly}
            onSelect={(key) => onSelect(viewFromKey(key))}
            handlers={handlers}
          />
          {title ? (
            <StripTitle title={title} tickets={titleTickets} />
          ) : (
            <div className={styles.spacer} />
          )}
          <div className={styles.end}>
            <div className={styles.noDrag}>
              {besidePlus}
              {newMenu}
            </div>
            {controls && <div className={styles.controls}>{controls}</div>}
          </div>
        </div>
      ) : (
        <nav className={styles.rail} aria-label="Goal navigation" data-labels={labels}>
          <div className={styles.railHead}>
            {newMenu}
            {!iconOnly && besidePlus}
          </div>
          <VerticalTabs
            aria-label="Goals"
            className={styles.vertical}
            value={current}
            onValueChange={(v) => onSelect(viewFromKey(v))}
            items={[
              { value: viewKey(BOARD), label: <FixedLabel tab={HOME} iconOnly={iconOnly} />, tooltip: tip(HOME.name) },
              { value: viewKey(FOR_YOU), label: <FixedLabel tab={TASKS} iconOnly={iconOnly} count={forYouCount} />, tooltip: tip(TASKS.name) },
              ...open.map((g) => ({
                value: g.id,
                label: (
                  <span className={styles.railLabel} draggable>
                    {iconOnly ? (
                      // Icon only, the status rides as the strip's dot, not as a line under the name.
                      <GoalContent goal={g} iconOnly />
                    ) : (
                      <>
                        <GoalGlyph icon={g.icon} color={g.color} />
                        <span className={styles.title}>{g.title}</span>
                      </>
                    )}
                  </span>
                ),
                tooltip: tip(goalTip(g)),
                summary: iconOnly ? undefined : (shortStatus(g.status) ?? undefined),
              })),
            ]}
            {...handlers}
          />
          <div className={styles.railFoot}>
            {iconOnly && besidePlus}
            {controls}
          </div>
        </nav>
      )}

      {menu && menuGoal && (
        <TabMenu
          x={menu.x}
          y={menu.y}
          label={`${menuGoal.title} tab`}
          onClose={closeMenu}
          items={[
            { label: 'Edit icon and color', onSelect: () => setDialog({ mode: 'edit', goal: menuGoal }) },
            { label: earlier, disabled: menuIndex === 0, onSelect: () => move(menuGoal.id, menuIndex - 1) },
            { label: later, disabled: menuIndex === open.length - 1, onSelect: () => move(menuGoal.id, menuIndex + 1) },
            { label: 'Close tab', onSelect: () => onClose(menuGoal.id) },
          ]}
        />
      )}

      <GoalDialog
        open={dialog !== null}
        initial={dialog?.mode === 'edit' ? { title: dialog.goal.title, icon: dialog.goal.icon, color: dialog.goal.color } : undefined}
        onOpenChange={(o) => !o && setDialog(null)}
        onSubmit={(value) => (dialog?.mode === 'edit' ? onUpdate(dialog.goal.id, value) : onCreate(value))}
      />
    </>
  )
}

type Handlers = {
  onContextMenu(e: MouseEvent): void
  onDragStart(e: DragEvent): void
  onDragOver(e: DragEvent): void
  onDrop(e: DragEvent): void
}

/** The horizontal strip: underlined tabs, one tab stop, arrow keys move the selection. */
function TopTabs({
  goals,
  current,
  forYouCount,
  iconOnly,
  onSelect,
  handlers,
}: {
  goals: Goal[]
  /** The selected view's key. */
  current: string
  forYouCount: number
  /** Only the tabs' icons show; each tab's name is its tooltip. */
  iconOnly: boolean
  /** Receives the picked tab's view key. */
  onSelect(key: string): void
  handlers: Handlers
}) {
  const values = [viewKey(BOARD), viewKey(FOR_YOU), ...goals.map((g) => g.id)]
  // The strip's one tab stop: the selected tab, or the first when what shows has no tab (Settings).
  const stop = values.includes(current) ? current : values[0]
  const listRef = useRef<HTMLDivElement>(null)

  // Tabs keep a readable width, so the strip can scroll: the selected tab is always brought into view.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-value="${CSS.escape(current)}"]`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [current])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = values.indexOf(current)
    const next =
      e.key === 'ArrowRight' ? values[(at + 1) % values.length]
      : e.key === 'ArrowLeft' ? values[(at - 1 + values.length) % values.length]
      : e.key === 'Home' ? values[0]
      : e.key === 'End' ? values[values.length - 1]
      : undefined
    if (next === undefined) return
    e.preventDefault()
    onSelect(next)
    // The event is spent by the next frame (React clears currentTarget), so the strip is found by its ref.
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(next)}"]`)?.focus())
  }

  /** A tab, with `tooltip` (its name, a goal's with its status) as its tooltip when only its icon shows. */
  const tab = (value: string, tooltip: string, content: ReactNode, draggable: boolean) => (
    <TooltipButton
      key={value}
      role="tab"
      tooltip={iconOnly ? tooltip : undefined}
      data-value={value}
      aria-selected={value === current}
      tabIndex={value === stop ? 0 : -1}
      draggable={draggable}
      className={styles.tab}
      onClick={() => onSelect(value)}
    >
      {content}
    </TooltipButton>
  )

  return (
    <div ref={listRef} role="tablist" aria-label="Goals" aria-orientation="horizontal" className={styles.tabs} onKeyDown={onKeyDown} {...handlers}>
      {tab(viewKey(BOARD), HOME.name, <FixedLabel tab={HOME} iconOnly={iconOnly} emphasis />, false)}
      {tab(viewKey(FOR_YOU), TASKS.name, <FixedLabel tab={TASKS} iconOnly={iconOnly} count={forYouCount} emphasis />, false)}
      {goals.map((g) => tab(g.id, goalTip(g), <GoalContent goal={g} iconOnly={iconOnly} dotTooltip={!iconOnly} />, true))}
    </div>
  )
}

/**
 * The open session's title in the strip, cut to fit. Only a title that is cut has a tooltip, the whole title: the strip
 * drags the window, so a cut title alone stops dragging (pointer events reach it), and one that fits keeps dragging and
 * repeats nothing.
 */
function StripTitle({ title, tickets }: { title: string; tickets?: LinearTicket[] }) {
  const [clipped, setClipped] = useState(false)
  // Hover only: the title is not a control and takes no focus; its words are the text itself.
  const { trigger, tooltip } = useHoverTooltip<HTMLParagraphElement>(clipped ? title : undefined, { focus: false })
  const { ref } = trigger
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setClipped(el.scrollWidth > el.clientWidth)
    measure()
    // The strip's width moves with the window and the tabs beside the title.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [ref, title])
  return (
    <Text {...trigger} variant="body-emphasis-sm" as="p" className={styles.stripTitle} data-clipped={clipped || undefined} data-strip-title>
      <TicketMark tickets={tickets} className={styles.stripMark} />
      {title}
      {tooltip}
    </Text>
  )
}

/**
 * A goal's status as a dot in its color, its label read out and, with `hover`, shown on hover. Off where the tab around
 * it already says the status in its own tooltip, so the two never show at once.
 */
function StatusDot({ status, hover }: { status: GoalStatus; hover: boolean }) {
  const label = STATUS_LABEL[status]
  const { trigger, tooltip: tip } = useHoverTooltip<HTMLSpanElement>(hover ? label : undefined, { focus: false })
  return (
    <span {...trigger} className={styles.dot} data-status={status}>
      <VisuallyHidden>{label}</VisuallyHidden>
      {tip}
    </span>
  )
}

/**
 * A goal tab's face in a strip: its glyph, title and a status dot when its status is worth a glance. The top strip sets
 * every title in emphasis; the pinned row only the selected tab's (`emphasis`). Icon only, the title is kept for the
 * tab's accessible name but not shown. `dotTooltip`: the dot says its status on hover, for a tab with no tooltip of its
 * own (the strip's, with titles showing).
 */
export function GoalContent({
  goal,
  emphasis = true,
  iconOnly = false,
  dotTooltip = false,
}: {
  goal: Goal
  emphasis?: boolean
  iconOnly?: boolean
  dotTooltip?: boolean
}) {
  return (
    <>
      <GoalGlyph icon={goal.icon} color={goal.color} />
      {iconOnly ? (
        <VisuallyHidden>{goal.title}</VisuallyHidden>
      ) : (
        <Text variant={emphasis ? 'body-emphasis-sm' : 'body-sm'} tone="inherit" as="span" className={styles.title}>
          {goal.title}
        </Text>
      )}
      {shortStatus(goal.status) && <StatusDot status={goal.status} hover={dotTooltip} />}
    </>
  )
}

/**
 * Home's or Tasks' name, or its icon with the name kept for screen readers; Tasks' count of due and overdue follow-ups
 * after it when there are any. The strip sets every name in emphasis (`emphasis`); the rail's row sets its own weight,
 * heavier only when chosen.
 */
function FixedLabel({
  tab: { name, Icon },
  iconOnly,
  count = 0,
  emphasis = false,
}: {
  tab: { name: string; Icon: LucideIcon }
  iconOnly: boolean
  count?: number
  emphasis?: boolean
}) {
  return (
    <>
      {iconOnly ? (
        <>
          <Icon size={16} aria-hidden focusable={false} />
          <VisuallyHidden>{name}</VisuallyHidden>
        </>
      ) : emphasis ? (
        <Text variant="body-emphasis-sm" tone="inherit" as="span">
          {name}
        </Text>
      ) : (
        name
      )}
      {count > 0 && (
        <Text variant="body-sm" tone="inherit" as="span" className={styles.count}>
          {count}
        </Text>
      )}
    </>
  )
}
