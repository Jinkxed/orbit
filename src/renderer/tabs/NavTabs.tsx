import { Text, TooltipButton, useHoverTooltip, VerticalTabs, VisuallyHidden } from '@orbit/design-system'
import { Bot, Globe, House, ListTodo, MoonStar, Puzzle, type LucideIcon } from 'lucide-react'
import type { LinearTicket } from '../../shared/tickets'
import { TicketMark } from '../board/TicketChip'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import styles from './NavTabs.module.css'
import { AGENTS, BOARD, FOR_YOU, SHIFTS, SITES, viewFromKey, viewKey } from '../views'
import type { Layout, NavLabels, View } from '../views'
import { FoldButton } from '../board/status'
import { RailEdge } from './RailEdge'
import { RAIL_DEFAULT, RAIL_ICONS } from './railSize'

export interface NavTabsProps {
  /** What is showing: the board, Tasks, Agents, Sites or Shifts; null lights no tab (Settings covers the view). */
  view: View | null
  layout: Layout
  /**
   * Names on the tabs of this layout's navigation (the strip, or the rail), or only their icons; the name is still each
   * tab's accessible name and tooltip. Icons only, the rail is folded.
   */
  labels?: NavLabels
  /** The rail's width with its names showing (railSize.ts). */
  railWidth?: number
  /** Saves the rail's width once a drag of its edge ends; without it the rail keeps its width and has no edge to drag. */
  onRailWidth?(width: number): void
  /** Folds the rail to its icons, or unfolds it; without it the rail has no fold button. */
  onRailLabels?(labels: NavLabels): void
  onSelect(view: View): void
  plugins?: readonly { key: string; label: string }[]
  /** Open todos due today or earlier; shown on the Tasks tab only when above zero. */
  forYouCount?: number
  /** What runs now and is known live (runningNow's jobs and liveRunningAgents); shown on the Agents tab only when above zero. */
  agentsCount?: number
  /** Controls at the end of the strip, or the foot of the rail. */
  controls?: ReactNode
  /** A notice (the update badge): before the controls at the strip's end, or heading the rail's foot, where appearing pushes no tab. */
  notice?: ReactNode
  /** Search, first at the strip's end (before the notice), spaced as the icons after it. */
  search?: ReactNode
  /** The open session's title, centered in the top strip while its thread shows; the rail shows none. */
  title?: string
  /** The Linear tickets that session created, shown read only before its title. */
  titleTickets?: LinearTicket[]
  /** Beside the title, off its right edge so the title stays centered (the open card's "+N side sessions"). */
  titleAside?: ReactNode
}

/**
 * The tabs, in order, in the rail and the strip alike: the board, Tasks' todos (with its count of due
 * follow-ups), Agents (what runs without Chad), Sites (the pages his agents published), and Shifts (work queued to run
 * later as ordinary sessions, read back in a morning brief).
 */
const FIXED = [
  { view: BOARD, name: 'Home', Icon: House },
  { view: FOR_YOU, name: 'Tasks', Icon: ListTodo },
  { view: AGENTS, name: 'Agents', Icon: Bot },
  { view: SITES, name: 'Sites', Icon: Globe },
  { view: SHIFTS, name: 'Shifts', Icon: MoonStar },
]
type FixedTab = (typeof FIXED)[number]

/** Each fixed tab's count by its view key: Tasks' due follow-ups, Agents' running count; the others have none. */
type TabCounts = Partial<Record<string, number>>

const fixedCount = (tab: FixedTab, counts: TabCounts) => counts[viewKey(tab.view)] ?? 0

/** The tabs as a top strip or a left rail. Same order and selection in both. */
export function NavTabs({
  view,
  layout,
  labels = 'text',
  railWidth = RAIL_DEFAULT,
  onRailWidth,
  onRailLabels,
  onSelect,
  plugins = [],
  forYouCount = 0,
  agentsCount = 0,
  controls,
  notice,
  search,
  title,
  titleTickets,
  titleAside,
}: NavTabsProps) {
  // A picked run's brief is still the Shifts tab.
  const current = view ? viewKey(view.kind === 'shifts' ? SHIFTS : view) : ''
  const tabs: FixedTab[] = [...FIXED, ...plugins.map(({ key, label }) => ({
    view: { kind: 'plugin', plugin: key } as View, name: label, Icon: Puzzle,
  }))]
  const counts: TabCounts = { [viewKey(FOR_YOU)]: forYouCount, [viewKey(AGENTS)]: agentsCount }
  // While the rail's edge is dragged, the rail shows whether the drag has it folded before anything is saved.
  const [dragFolded, setDragFolded] = useState<boolean | null>(null)
  const shownLabels: NavLabels = dragFolded === null ? labels : dragFolded ? 'icons' : 'text'
  const iconOnly = shownLabels === 'icons'
  const fold = onRailLabels && ((folded: boolean) => onRailLabels(folded ? 'icons' : 'text'))
  /** A tab's tooltip: its name, needed only when the name does not show. */
  const tip = (name: string) => (iconOnly ? name : undefined)
  return layout === 'top' ? (
    <div className={styles.strip} data-titled={title ? '' : undefined} data-labels={labels}>
      <TopTabs tabs={tabs} current={current} counts={counts} iconOnly={iconOnly} onSelect={(key) => onSelect(viewFromKey(key))} />
      {title && (
        <div className={styles.stripCenter}>
          <StripTitle title={title} tickets={titleTickets} />
        </div>
      )}
      {/* The same element with or without a title, so search keeps its query and focus as a thread opens or closes. */}
      <div className={styles.stripRight}>
        {title && titleAside && <div className={styles.stripAside}>{titleAside}</div>}
        <div className={styles.end}>
          {search && <div className={styles.search}>{search}</div>}
          {notice}
          {controls}
        </div>
      </div>
    </div>
  ) : (
    <nav className={styles.rail} aria-label="Main navigation" data-labels={shownLabels} style={{ width: iconOnly ? RAIL_ICONS : railWidth }}>
      {/* As Previous work's: named, at the rail's top right beside the window's traffic lights; folded, under them. */}
      {fold && (
        <FoldButton
          label={iconOnly ? 'Expand left nav' : 'Collapse left nav'}
          folded={iconOnly}
          className={styles.fold}
          onClick={() => fold(!iconOnly)}
        />
      )}
      <VerticalTabs
        aria-label="Navigation"
        className={styles.vertical}
        value={current}
        onValueChange={(v) => onSelect(viewFromKey(v))}
        items={tabs.map((t) => ({
          value: viewKey(t.view),
          label: <FixedLabel tab={t} iconOnly={iconOnly} count={fixedCount(t, counts)} />,
          tooltip: tip(t.name),
        }))}
      />
      <div className={styles.railFoot}>
        {notice}
        {controls}
      </div>
      {onRailWidth && fold && (
        <RailEdge folded={labels === 'icons'} width={railWidth} onPreview={setDragFolded} onWidth={onRailWidth} onFold={fold} />
      )}
    </nav>
  )
}

/** The horizontal strip: underlined tabs, one tab stop, arrow keys move the selection. */
function TopTabs({
  tabs,
  current,
  counts,
  iconOnly,
  onSelect,
}: {
  tabs: FixedTab[]
  /** The selected view's key. */
  current: string
  counts: TabCounts
  /** Only the tabs' icons show; each tab's name is its tooltip. */
  iconOnly: boolean
  /** Receives the picked tab's view key. */
  onSelect(key: string): void
}) {
  const values = tabs.map((t) => viewKey(t.view))
  // The strip's one tab stop: the selected tab, or the first when what shows has no tab (Settings).
  const stop = values.includes(current) ? current : values[0]
  const listRef = useRef<HTMLDivElement>(null)

  // Tabs keep a readable width, so the strip can scroll: the selected tab is always brought into view.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-value="${CSS.escape(current)}"]`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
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

  return (
    <div ref={listRef} role="tablist" aria-label="Navigation" aria-orientation="horizontal" className={styles.tabs} onKeyDown={onKeyDown}>
      {tabs.map((t) => {
        const value = viewKey(t.view)
        return (
          // Its name is its tooltip only when just its icon shows.
          <TooltipButton
            key={value}
            role="tab"
            tooltip={iconOnly ? t.name : undefined}
            data-value={value}
            aria-selected={value === current}
            tabIndex={value === stop ? 0 : -1}
            className={styles.tab}
            onClick={() => onSelect(value)}
          >
            <FixedLabel tab={t} iconOnly={iconOnly} count={fixedCount(t, counts)} emphasis />
          </TooltipButton>
        )
      })}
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
 * Home's, Tasks', Agents', Sites' or Shifts' name, or its icon with the name kept for screen readers; its count after it when
 * above zero (Tasks' due and overdue follow-ups, Agents' running count). The strip sets every name in emphasis (`emphasis`); the rail's row sets its own weight,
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
        <Text variant="body-emphasis-sm" tone="inherit" as="span" className={styles.title}>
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
