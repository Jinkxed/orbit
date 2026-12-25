import { Text, TooltipButton, VerticalTabs, VisuallyHidden } from '@orbit/design-system'
import { Bot, Globe, House, ListTodo, MoonStar, Puzzle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import styles from './NavTabs.module.css'
import { AGENTS, BOARD, FOR_YOU, SHIFTS, SITES, viewFromKey, viewKey } from '../views'
import type { Layout, NavLabels, View } from '../views'
import { ColumnIcon, FoldButton } from '../board/status'
import { RailEdge } from './RailEdge'
import { RAIL_DEFAULT, RAIL_ICONS } from './railSize'

export interface NavTabsProps {
  /** The current view. Settings passes null so no tab is selected. */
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
  agentsNeedingYou?: number
  /** Controls at the end of the strip, or the foot of the rail. */
  controls?: ReactNode
  /** A notice (the update badge): before the controls at the strip's end, or heading the rail's foot, where appearing pushes no tab. */
  notice?: ReactNode
  /** Search, first at the strip's end (before the notice), spaced as the icons after it. */
  search?: ReactNode
}

/**
 * The tabs, in order, in the rail and the strip alike: Home, Agents (what runs without Chad), Tasks' todos (with
 * its count of due follow-ups), Sites (the pages his agents published), and Shifts (work queued to run
 * later as ordinary sessions, read back in a morning brief).
 */
const FIXED = [
  { view: BOARD, name: 'Home', Icon: House },
  { view: AGENTS, name: 'Agents', Icon: Bot },
  { view: FOR_YOU, name: 'Tasks', Icon: ListTodo },
  { view: SITES, name: 'Sites', Icon: Globe },
  { view: SHIFTS, name: 'Shifts', Icon: MoonStar },
]
type FixedTab = (typeof FIXED)[number]

type TabCounts = Partial<Record<string, { count: number; attention?: number }>>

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
  agentsNeedingYou = 0,
  controls,
  notice,
  search,
}: NavTabsProps) {
  // A picked run's brief is still the Shifts tab.
  const current = view ? viewKey(view.kind === 'shifts' ? SHIFTS : view) : ''
  const tabs: FixedTab[] = [...FIXED, ...plugins.map(({ key, label }) => ({
    view: { kind: 'plugin', plugin: key } as View, name: label, Icon: Puzzle,
  }))]
  const counts: TabCounts = {
    [viewKey(FOR_YOU)]: { count: forYouCount },
    [viewKey(AGENTS)]: { count: agentsCount, attention: agentsNeedingYou },
  }
  // While the rail's edge is dragged, the rail shows whether the drag has it folded before anything is saved.
  const [dragFolded, setDragFolded] = useState<boolean | null>(null)
  const shownLabels: NavLabels = dragFolded === null ? labels : dragFolded ? 'icons' : 'text'
  const iconOnly = shownLabels === 'icons'
  const fold = onRailLabels && ((folded: boolean) => onRailLabels(folded ? 'icons' : 'text'))
  return layout === 'top' ? (
    <div className={styles.strip} data-labels={labels}>
      <TopTabs tabs={tabs} current={current} counts={counts} iconOnly={iconOnly} onSelect={(key) => onSelect(viewFromKey(key))} />
      <div className={styles.stripRight}>
        <div className={styles.end}>
          {search && <div className={styles.search}>{search}</div>}
          {notice}
          {controls}
        </div>
      </div>
    </div>
  ) : (
    <nav className={styles.rail} aria-label="Main navigation" data-labels={shownLabels} style={{ width: iconOnly ? RAIL_ICONS : railWidth }}>
      <div className={styles.railBody}>
        {/* Named beside the window's traffic lights; folded under them. */}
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
            onReselect: t.view.kind === 'agents' ? () => onSelect(t.view) : undefined,
            label: <FixedLabel tab={t} iconOnly={iconOnly} {...counts[viewKey(t.view)]} />,
            tooltip: iconOnly || t.view.kind === 'plugin' ? t.name : undefined,
          }))}
        />
        <div className={styles.railFoot}>
          {notice}
          {controls}
        </div>
        {onRailWidth && fold && (
          <RailEdge folded={labels === 'icons'} width={railWidth} onPreview={setDragFolded} onWidth={onRailWidth} onFold={fold} />
        )}
      </div>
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
            <FixedLabel tab={t} iconOnly={iconOnly} {...counts[viewKey(t.view)]} emphasis />
          </TooltipButton>
        )
      })}
    </div>
  )
}

/**
 * The tab's name or icon, with the name kept for screen readers in icon mode. Agents and Tasks show a positive count
 * after the label. The strip emphasizes every label and the rail emphasizes the selected one.
 */
function FixedLabel({
  tab: { name, Icon },
  attention = 0,
  iconOnly,
  count = 0,
  emphasis = false,
}: {
  tab: FixedTab
  iconOnly: boolean
  attention?: number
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
        <span className={styles.title}>{name}</span>
      )}
      {attention > 0 && (
        <span className={styles.attention} title="Needs you" role="img"
          aria-label={`${attention} ${attention === 1 ? 'needs' : 'need'} you`}>
          {!iconOnly && <ColumnIcon column="needs_you" />}
          {attention}
        </span>
      )}
      {count > 0 && (
        <Text variant="body-sm" tone="inherit" as="span" className={styles.count} title={attention ? 'Running' : undefined}
          role={attention ? 'img' : undefined} aria-label={attention ? `${count} running` : undefined} data-running={attention > 0 || undefined}>
          {count}
        </Text>
      )}
    </>
  )
}
