import { Text, VerticalTabs, VisuallyHidden } from '@orbit/design-system'
import type { LinearTicket } from '../../shared/tickets'
import { TicketMark } from '../board/TicketChip'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import type { Goal, GoalPatch, GoalStatus, NewGoal } from '../../shared/types'
import { GoalDialog } from '../goal/GoalDialog'
import { GoalGlyph, STATUS_LABEL } from '../goal/look'
import styles from './GoalTabs.module.css'
import { BOARD, FOR_YOU, viewFromKey, viewKey } from '../views'
import type { Layout, View, ViewIntent } from '../views'
import { NewMenu } from './NewMenu'
import { moveTo } from './moveTo'
import { TabMenu } from './TabMenu'

export interface GoalTabsProps {
  goals: Goal[]
  /** What is showing: the board, For You or a goal; null lights no tab (Settings covers the view). */
  view: View | null
  layout: Layout
  /** Picks a view; "New Todo" picks For You with the intent to focus its quick add. */
  onSelect(view: View, intent?: ViewIntent): void
  /** Open todos due today or earlier; shown on the For You tab only when above zero. */
  forYouCount?: number
  /** Every goal id in its new tab order. */
  onReorder(orderedIds: string[]): void
  onClose(id: string): void
  onCreate(input: NewGoal): void | Promise<void>
  onUpdate(id: string, patch: GoalPatch): void | Promise<void>
  /** Controls at the end of the strip, or the foot of the rail. */
  controls?: ReactNode
  /** The open session's title, centered in the top strip while its thread shows; the rail shows none. */
  title?: string
  /** The Linear tickets that session created, shown read only before its title. */
  titleTickets?: LinearTicket[]
}

/** A short status for a tab; Ready says nothing worth a glance. */
function shortStatus(status: GoalStatus): string | null {
  return status === 'ready' ? null : STATUS_LABEL[status]
}

/** The goal tabs as a top strip or a left rail. Same order, selection and menu in both. */
export function GoalTabs({
  goals,
  view,
  layout,
  onSelect,
  forYouCount = 0,
  onReorder,
  onClose,
  onCreate,
  onUpdate,
  controls,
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
  return (
    <>
      {layout === 'top' ? (
        <div className={styles.strip} data-titled={title ? '' : undefined}>
          <TopTabs goals={open} current={current} forYouCount={forYouCount} onSelect={(key) => onSelect(viewFromKey(key))} handlers={handlers} />
          {title ? (
            <Text variant="body-emphasis-sm" as="p" className={styles.stripTitle} title={title} data-strip-title>
              <TicketMark tickets={titleTickets} className={styles.stripMark} />
              {title}
            </Text>
          ) : (
            <div className={styles.spacer} />
          )}
          <div className={styles.end}>
            <div className={styles.noDrag}>{newMenu}</div>
            {controls && <div className={styles.controls}>{controls}</div>}
          </div>
        </div>
      ) : (
        <nav className={styles.rail} aria-label="Goal navigation">
          <div className={styles.railHead}>
            {newMenu}
          </div>
          <VerticalTabs
            aria-label="Goals"
            className={styles.vertical}
            value={current}
            onValueChange={(v) => onSelect(viewFromKey(v))}
            items={[
              { value: viewKey(BOARD), label: 'Board' },
              { value: viewKey(FOR_YOU), label: <ForYouLabel count={forYouCount} /> },
              ...open.map((g) => ({
                value: g.id,
                label: (
                  <span className={styles.railLabel} draggable>
                    <GoalGlyph icon={g.icon} color={g.color} />
                    <span className={styles.title}>{g.title}</span>
                  </span>
                ),
                summary: shortStatus(g.status) ?? undefined,
              })),
            ]}
            {...handlers}
          />
          {controls && <div className={styles.railFoot}>{controls}</div>}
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
  onSelect,
  handlers,
}: {
  goals: Goal[]
  /** The selected view's key. */
  current: string
  forYouCount: number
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

  const tab = (value: string, content: ReactNode, draggable: boolean) => (
    <button
      key={value}
      type="button"
      role="tab"
      data-value={value}
      aria-selected={value === current}
      tabIndex={value === stop ? 0 : -1}
      draggable={draggable}
      className={styles.tab}
      onClick={() => onSelect(value)}
    >
      {content}
    </button>
  )

  return (
    <div ref={listRef} role="tablist" aria-label="Goals" aria-orientation="horizontal" className={styles.tabs} onKeyDown={onKeyDown} {...handlers}>
      {tab(viewKey(BOARD), <Text variant="body-emphasis-sm" tone="inherit" as="span">Board</Text>, false)}
      {tab(viewKey(FOR_YOU), <ForYouLabel count={forYouCount} />, false)}
      {goals.map((g) => tab(g.id, <GoalContent goal={g} />, true))}
    </div>
  )
}

/**
 * A goal tab's face in a strip: its glyph, title and a status dot when its status is worth a glance. The top strip sets
 * every title in emphasis; the pinned row only the selected tab's (`emphasis`).
 */
export function GoalContent({ goal, emphasis = true }: { goal: Goal; emphasis?: boolean }) {
  const status = shortStatus(goal.status)
  return (
    <>
      <GoalGlyph icon={goal.icon} color={goal.color} />
      <Text variant={emphasis ? 'body-emphasis-sm' : 'body-sm'} tone="inherit" as="span" className={styles.title}>
        {goal.title}
      </Text>
      {status && (
        <span className={styles.dot} data-status={goal.status} title={status}>
          <VisuallyHidden>{status}</VisuallyHidden>
        </span>
      )}
    </>
  )
}

/** "For You", with the count of due and overdue follow-ups after it when there are any. */
function ForYouLabel({ count }: { count: number }) {
  return (
    <>
      <Text variant="body-emphasis-sm" tone="inherit" as="span">For You</Text>
      {count > 0 && (
        <Text variant="body-sm" tone="inherit" as="span" className={styles.count}>
          {count}
        </Text>
      )}
    </>
  )
}
