import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { Bot, CircleMinus } from 'lucide-react'
import { createContext, useContext, useMemo, useState, type ReactNode, type Ref } from 'react'
import { checkGroupLabel } from '../../shared/board'
import { isRecord, isStrings } from '../../shared/guards'
import type { DraftList } from '../../shared/portableAgents'
import { ColumnHead, ColumnIcon } from '../board/status'
import board from '../board/Board.module.css'
import { GroupSection } from '../grouping/GroupSection'
import { defaultGroupLabel, onCard, useGroupDrag } from '../grouping/useGroupDrag'
import { useAction } from '../state/useAction'
import { sectionOrder, groups, type Group } from './overview'
import type { Summary } from './weekly'
import styles from './Agents.module.css'

type AgentGroup = { id: string; label: string; members: string[] }
const storageKey = 'orbit.agents.groups.v1'

const agentKey = (row: Summary) => row.id

function load(): AgentGroup[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(saved)) return saved.filter((g): g is AgentGroup =>
      isRecord(g) && typeof g.id === 'string' && typeof g.label === 'string' && isStrings(g.members))
  } catch { /* A storage failure is reported when a change is attempted. */ }
  return []
}

function useAgentGroups({ drafts, unreadableIds, problems }: DraftList, loading: boolean) {
  const [layout, setLayout] = useState(load)
  const [naming, setNaming] = useState<string | null>(null)
  const { run, error } = useAction()
  const actions = useMemo(() => {
    const membership = new Map<string, string>()
    // Only a complete local draft list can establish an archive. Standing keys
    // (source:id) can disappear even on a successful read while the cloud list loads.
    if (layout.length) {
      const incomplete = loading || (problems.length > 0 && !unreadableIds)
      const local = new Set(drafts.map(d => d.id))
      for (const id of unreadableIds ?? []) local.add(id)
      for (const group of layout) {
        const members = group.members.filter(id => incomplete || id.includes(':') || local.has(id))
        if (members.length >= 2) for (const id of members) membership.set(id, group.id)
      }
    }
    function save(next: AgentGroup[]) {
      try { localStorage.setItem(storageKey, JSON.stringify(next)) }
      catch { throw new Error('Could not save agent groups on this device.') }
      setLayout(next)
    }
    function without(...ids: string[]) {
      return layout.map(g => ({ ...g, members: g.members.filter(m => !ids.includes(m)) }))
        .filter(g => g.members.length >= 2)
    }
    async function move(row: Summary, to: string | null) {
      save(without(row.id).map(g => g.id === to ? { ...g, members: [...g.members, row.id] } : g))
    }
    return {
      membership, move,
      pair: async (a: Summary, b: Summary) => {
        const id = crypto.randomUUID()
        const label = defaultGroupLabel(a.snapshot?.folder ?? null, b.snapshot?.folder ?? null)
        save([...without(a.id, b.id), { id, label, members: [a.id, b.id] }])
        setNaming(id)
      },
      onNamed: () => setNaming(null),
      onRename: async (id: string, label: string) => save(layout.map(g => g.id === id ? { ...g, label: checkGroupLabel(label) } : g)),
      onDissolve: async (id: string) => save(layout.filter(g => g.id !== id)),
      leave: (row: Summary) => void run(() => move(row, null)),
    }
  }, [layout, run, drafts, unreadableIds, problems, loading])
  const drag = useGroupDrag<Summary>({
    type: 'application/x-orbit-agent', key: agentKey, run,
    groupOf: row => actions.membership.get(row.id) ?? null, refusesSection: onCard,
    pair: actions.pair, move: actions.move,
  })
  // Outside a drag, a coverage or session update must not wake every draggable row.
  const source = drag.source
  const target = drag.dragging ? drag.item : undefined
  const items = useMemo(() => ({ source, target, membership: actions.membership, leave: actions.leave }), [source, target, actions])
  return { layout, drag, naming, error, items, ...actions }
}

const Grouping = createContext<ReturnType<typeof useAgentGroups>['items'] | null>(null)

/** Keep drag feedback outside the memoized agent content and its session lookups. */
export function AgentItem({ row, itemRef, detail, children }: {
  row: Summary; itemRef: Ref<HTMLLIElement>; detail?: boolean; children: ReactNode
}) {
  const grouping = useContext(Grouping)
  const from = grouping?.membership.get(row.id) ?? null
  const drop = from === null ? grouping?.target?.(row) : undefined
  return <li ref={itemRef} aria-label={row.name} data-state={row.external?.state} data-land-key={detail ? undefined : row.id}
    {...grouping?.source(row)} {...drop?.props}
    className={drop?.active ? `${styles.item} ${board.dropTarget}` : styles.item}>
    {children}
    {grouping && from !== null && <span className={styles.remove}>
      <HoverTooltip content="Remove from group" focusable={false}>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<CircleMinus />} aria-label={`Remove ${row.name} from group`}
          onClick={() => grouping.leave(row)} />
      </HoverTooltip>
    </span>}
  </li>
}

export type OverviewCards = Record<Group, { id?: string; assistant?: boolean; card: ReactNode }[]>

export function AgentSections({ cards, list, loading }: { cards: OverviewCards; list: DraftList; loading: boolean }) {
  const grouping = useAgentGroups(list, loading)
  const { layout, membership, drag, naming, onNamed, onRename, onDissolve, error } = grouping
  // Partition in status order once per data or layout change, never on drag-over.
  const { members, ungrouped } = useMemo(() => {
    const members = new Map(layout.map(g => [g.id, [] as ReactNode[]]))
    const assistants: ReactNode[] = []
    const ungrouped = sectionOrder.map(section => {
      if (section === 'assistants') return { section, items: assistants }
      const items: ReactNode[] = []
      for (const { id, assistant, card } of cards[section]) {
        const groupId = id && membership.get(id)
        if (groupId) members.get(groupId)!.push(card)
        else if (assistant) assistants.push(card)
        else items.push(card)
      }
      return { section, items }
    })
    return { members, ungrouped }
  }, [cards, layout, membership])
  const sections = ungrouped.map(({ section, items }) => {
    if (!items.length) return null
    const { label, column } = groups[section]
    const drop = drag.section(section)
    return <section key={section} aria-label={label} {...drop.props} className={drop.active ? `${styles.section} ${board.dropSpace}` : styles.section}>
      <ColumnHead icon={column ? <ColumnIcon column={column} spin={section === 'running'} /> : <Bot size={14} aria-hidden />}
        label={label} count={items.length} className={styles.columnHead} />
      <ul className={styles.rows}>{items}</ul>
    </section>
  })
  return <Grouping.Provider value={grouping.items}>
    {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    {layout.map(group => {
      const items = members.get(group.id)!
      return items.length > 0 && <GroupSection key={group.id} group={group} count={items.length}
        className={styles.section} headingClassName={styles.columnHead} drop={drag.group(group)}
        naming={naming === group.id} onNamed={onNamed} onRename={onRename} onDissolve={onDissolve}>
        <ul className={styles.rows} aria-label={`Agents in ${group.label}`}>{items}</ul>
      </GroupSection>
    })}
    {sections}
  </Grouping.Provider>
}
