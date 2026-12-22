import { weekBounds } from '../../shared/schedule'
import { groups, groupOf, groupOrder, sessionReader, type Group } from './overview'
import { ManageButton, ManagedCard } from './ManagedCard'
import type { OrbitBridge, OutsideRow, Provider } from '../../shared/types'
import { HostFilter, matchesHost } from '../board/HostFilter'
import { HostMark, HOST_COLOR, HOST, OrbitManagedMark } from '../board/brands'
import { Assumptions, AgentSummary, Scorecard } from './Scorecard'
import { summarize, activity, useAssumptions, type Entry, type Summary } from './weekly'
import panel from '../thread/ConversationPanel.module.css'
import rail from '../thread/SubagentsPanel.module.css'
import { useManagedAgents, scheduleLabel } from './ManagedAgents'
import { Button, HoverTooltip, Text, ToggleGroup } from '@orbit/design-system'
import { CalendarClock, Cloud, RefreshCw, FileUp, PanelRightClose, PanelRightOpen, SlidersHorizontal } from 'lucide-react'
import { useLayoutEffect, useCallback, useRef, useState, useEffect, useMemo } from 'react'
import type { ReactNode } from 'react'
import { STANDING_SOURCES } from '../../shared/standing'
import type { StandingAgent, StandingList } from '../../shared/standing'
import { errorMessage } from '../../shared/errors'
import boardStyles from '../board/Board.module.css'
import { ColumnHead, ColumnIcon } from '../board/status'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import type { RunningJob, managedActivity } from './running'
import { AgentRow, RunningRow } from './AgentRow'
import styles from './Agents.module.css'

const orbitMark = <OrbitManagedMark size={20} />

export interface AgentsProps {
  onDraft?: (text: string) => void
  timeZone?: string
  bridge?: Pick<OrbitBridge, 'portable' | 'onChange'>
  /** Standing agents and unreadable sources, in main's order; null until the first read. */
  standing: StandingList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** Background jobs running now across the board's sessions (runningNow). */
  running: RunningJob[]
  byRun?: ReadonlyMap<string, OutsideRow>
  managedWork?: ReturnType<typeof managedActivity>
  now: number
  /** Refreshes standing agents and Running now, returning any read errors that belong to this click. */
  onRefresh(): Promise<void | string[]>
  /** Opens a standing agent, or one of its runs, in its app or on the web; rejects with why. */
  onOpen(key: string, runId?: string): Promise<unknown>
  /** Shows a session in Orbit: a running job's, or a standing agent's that is one (StandingAgent.session). */
  onGoTo(target: Pick<RunningJob, 'ref'>): void
  /** Shows a shift item's run on the Shifts tab (View shift on its row). */
  onViewShift?(shiftRunId: string): void
  /** A standing agent to land on (a search result picked, by its key): it flashes once the tab lists it. */
  focus?: LandOn | null
  /** The landing was handled, so a later return to the tab does not repeat it. */
  onFocused?(): void
}

/** When an agent last ran (epoch ms); 0 when it has not, so it sorts last. */
const lastRunAt = (a: StandingAgent): number => (a.lastRun ? Date.parse(a.lastRun.at) || 0 : 0)

/**
 * The two sections of standing agents, in page order, each with its rows' order: those with a schedule in main's
 * (needs you, then failed, then next run), then the cloud runs newest first by their last run, as a list of runs reads.
 */
const STANDING_SECTIONS = [
  { label: '3rd Party Agents', icon: <CalendarClock size={14} aria-hidden color="var(--status-recent)" />, cloud: false, order: (rows: StandingAgent[]) => rows },
  {
    label: 'In the cloud',
    icon: <Cloud size={14} aria-hidden color="var(--fg-accent-blue)" />,
    cloud: true,
    order: (rows: StandingAgent[]) => rows.sort((a, b) => lastRunAt(b) - lastRunAt(a)),
  },
]

export function Agents({ bridge, onDraft, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, standing, errors, running, byRun, managedWork, now, onRefresh, onOpen, onGoTo, onViewShift, focus = null, onFocused }: AgentsProps) {
  const pageRef = useRef<HTMLDivElement>(null)
  // Match Home's stable dispatchers. The shell rebinds its actions as session rows change.
  const latest = useRef({ onOpen, onGoTo, onViewShift })
  useLayoutEffect(() => { latest.current = { onOpen, onGoTo, onViewShift } })
  const actions = useMemo(() => ({
    onOpen: (...args) => latest.current.onOpen(...args),
    onGoTo: target => latest.current.onGoTo(target),
    onViewShift: id => latest.current.onViewShift?.(id),
  }) satisfies Pick<AgentsProps, 'onOpen' | 'onGoTo' | 'onViewShift'>, [])

  // A click while a refresh runs asks again (main stops a fetch that hangs and starts anew); the spinner follows the
  // latest request alone, so one it replaced cannot stop it early.
  const [refreshing, setRefreshing] = useState(false)
  const [refreshErrors, setRefreshErrors] = useState<string[]>([])
  const refreshes = useRef(0)
  const openRun = useCallback((id: string) => actions.onGoTo({ ref: { type: 'run', id } }), [actions])
  const managed = useManagedAgents(bridge, openRun)
  const [host, setHost] = useState<Provider | null>(null)
  const [native, setNative] = useState(false)
  const [roi, setROI] = useState(false)
  const [selected, select] = useState<string | null>(null)
  const [assumptions, showAssumptions] = useState(false)
  const start = useMemo(() => weekBounds(now, timeZone).start, [now, timeZone])
  const controls = useAssumptions(start)
  const [filter, setFilter] = useState<Group | null>(null)
  const reset = () => { setHost(null); setNative(false); setFilter(null) }
  const [editorResult, setEditorResult] = useState<string>()
  const editing = !!managed.editor
  useEffect(() => {
    if (!editing) setEditorResult(undefined)
    else if (focus) setEditorResult(focus.key)
  }, [editing, focus])
  const reveal = !!focus
  useEffect(() => {
    if (focus) { reset(); setROI(false); select(null); showAssumptions(false) }
  }, [focus])
  useLandOn(pageRef, focus, standing !== null, onFocused)
  const refresh = async () => {
    const asked = ++refreshes.current
    setRefreshing(true)
    const [tab, refreshed] = await Promise.allSettled([
      (async () => onRefresh())(),
      managed.refresh(),
    ])
    if (asked !== refreshes.current) return
    const nextErrors = tab.status === 'fulfilled' ? tab.value ?? [] : [errorMessage(tab.reason)]
    setRefreshErrors(refreshed.status === 'rejected' ? [...nextErrors, errorMessage(refreshed.reason)] : nextErrors)
    setRefreshing(false)
  }
  const { list, editor } = managed
  const visible = (provider: Provider) => reveal || (!native && matchesHost(host, provider))
  const agents = standing?.agents.filter(a => visible(a.provider)) ?? []
  const jobs = running.filter(job => visible(job.provider))
  const problems = standing?.problems ?? []
  // A scoped patch keeps all other draft and snapshot objects. Reuse their summaries
  // until the week, clock, or assumptions change.
  const minute = Math.floor(now / 60000)
  const cache = useMemo(() => new WeakMap<object, Summary>(), [start, minute, controls.values])
  const cardNow = useMemo(() => now, [minute, standing]) // eslint-disable-line react-hooks/exhaustive-deps
  const summary = (entry: Entry) => {
    const key = entry.draft ?? entry.external!
    const previous = cache.get(key)
    if (previous && previous.snapshot === entry.snapshot) return previous
    const next = summarize(entry, start, now, controls.values)
    cache.set(key, next)
    return next
  }
  const drafts = list.drafts.map(draft => summary({
    id: draft.id, name: draft.definition.name, draft, snapshot: list.portfolio?.[draft.id],
  })).filter(row => reveal || !host || (row.snapshot && matchesHost(host, row.snapshot.provider)))
  const byAgent = new Map(agents.map(external => [
    external, summary({ id: external.key, name: external.name, external }),
  ]))
  const rows = [...drafts, ...byAgent.values()]
  const showingROI = roi && !reveal
  const current = rows.find(row => row.id === selected)
  const expanded = !!current || assumptions
  const choose = useCallback((row: Summary) => { select(row.id); showAssumptions(false) }, [])
  const adjust = () => { select(null); setROI(true); showAssumptions(true) }
  const changeView = (v: string) => {
    select(null)
    setROI(v === 'roi')
    showAssumptions(false)
  }
  const active = showingROI || reveal ? null : filter
  const counts = { 'needs-you': 0, running: jobs.length, ran: 0, idle: 0 }
  const readSessions = useMemo(() => sessionReader(cardNow), [cardNow])
  const overview = !showingROI && !editing
  const linked = managedWork?.running.length ? new Set<string>() : null
  const managedCards = !overview ? [] : drafts.map(row => {
    const sessions = readSessions(row, byRun, managedWork?.active)
    if (linked) for (const session of sessions) linked.add(session.runId)
    const group = groupOf(row, sessions)
    counts[group]++
    return { row, sessions, group }
  }).filter(card => !active || active === card.group).sort((a, b) =>
    groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group) ||
    (b.row.snapshot?.history[0]?.at ?? 0) - (a.row.snapshot?.history[0]?.at ?? 0))
  const providers = !overview ? agents : agents.filter(agent => {
    const group = groupOf(byAgent.get(agent)!)
    counts[group]++
    return !active || active === group
  })
  // A live conversation survives archive. Keep it reachable from the badge without duplicating agent cards.
  if (overview && linked && managedWork) {
    for (const job of managedWork.running) {
      if (!linked.has(job.ref.id) && (reveal || matchesHost(host, job.provider))) {
        jobs.push(job)
        counts.running++
      }
    }
  }
  const showJobs = !showingROI && (!active || active === 'running') && jobs.length > 0
  const managedCount = showingROI ? drafts.length : managedCards.length
  const empty = standing && !managedCount && !providers.length && !problems.length && !showJobs
  const result = editing && agents.find(a => a.key === (focus?.key ?? editorResult))
  return (
    <div ref={pageRef} className={`${rail.layout} ${styles.workspace}`} data-panel={expanded && !editing ? 'open' : 'closed'}>
      <div className={styles.scroll}>
        <div className={styles.page}>
          <div className={styles.head}>
            <Text variant="heading-h3" as="h1">Agents</Text>
            {!editing && <>
              <ToggleGroup aria-label="Agents view" items={[{ value: 'overview', label: 'Overview' }, { value: 'roi', label: 'ROI' }]}
                value={showingROI ? 'roi' : 'overview'} onValueChange={changeView} />
              <div className={styles.filters}>
                <Text as="span" variant="body-sm" tone="secondary" title={`Since Monday at midnight · ${timeZone}`}>This week</Text>
                <HoverTooltip content={native ? 'Show all agents' : 'Managed by Orbit'} focusable={false}>
                  <Button hierarchy="ghost" size="sm" iconOnly startIcon={orbitMark} aria-label="Managed by Orbit" aria-pressed={native}
                    onClick={() => { select(null); setNative(!native) }} />
                </HoverTooltip>
                <HostFilter host={host} onChange={next => { select(null); setHost(next) }} />
              </div>
              {bridge?.portable && <HoverTooltip content="Import agent" focusable={false}>
                <Button hierarchy="ghost" iconOnly size="sm" startIcon={<FileUp />} aria-label="Import" disabled={managed.busy} onClick={() => void managed.importFile()} />
              </HoverTooltip>}
            </>}
            <HoverTooltip content="Refresh" focusable={false}>
              <Button hierarchy="ghost" size="sm" iconOnly startIcon={<RefreshCw className={refreshing ? boardStyles.spin : undefined} />}
                aria-label="Refresh agents" aria-busy={refreshing} onClick={() => void refresh()} />
            </HoverTooltip>
          </div>
          {[...new Set([...errors, ...refreshErrors, ...managed.errors, ...(controls.failed ? ['Could not save assumptions on this device.'] : [])])].map(error =>
            <Text key={error} variant="body-sm" tone="system-destructive" role="alert">{error}</Text>)}
          {result && <ul className={styles.rows} aria-label="Search result">
            <AgentRow key={result.key} agent={result} now={cardNow} onOpen={actions.onOpen} onGoTo={actions.onGoTo} summary={byAgent.get(result)!} onDraft={onDraft} />
          </ul>}
          {editor}
          {!editing && <>
            {!showingROI && (rows.length > 0 || jobs.length > 0) && (
              <div role="group" aria-label="Filter by activity" className={styles.activityFilters}>
                <Button size="sm" hierarchy="ghost" aria-pressed={!active} onClick={() => { setFilter(null); select(null) }}>All</Button>
                {groupOrder.map(key =>
                  <Button key={key} size="sm" hierarchy="ghost" aria-pressed={active === key}
                    startIcon={<ColumnIcon column={groups[key].column} spin={key === 'running' && counts.running > 0} />}
                    onClick={() => { setFilter(active === key ? null : key); select(null) }}>
                    {groups[key].label} <span className={styles.count}>{counts[key]}</span>
                  </Button>)}
              </div>
            )}
            {empty && (host || native || active ? <Button hierarchy="ghost" onClick={reset}>No matching agents. Clear filters</Button>
              : <Text variant="body-sm" tone="tertiary">{showingROI ? 'No agents to measure this week.' : 'Nothing is scheduled or running.'}</Text>)}
            {bridge?.portable && <Section label="Orbit Managed" icon={orbitMark} count={managedCount}>
              {showingROI && drafts.length > 0 ? <Scorecard rows={drafts} select={choose} /> :
                <ul className={styles.rows}>
                  {managedCards.map(({ row, sessions, group }) =>
                    <ManagedCard key={row.id} sessions={sessions} group={group} row={row} selected={row === current}
                      onGoTo={actions.onGoTo} edit={managed.edit} open={choose} controls={controls} now={cardNow} timeZone={timeZone}
                      schedule={scheduleLabel(list.localSchedules?.[row.id])} />)}
                </ul>}
            </Section>}
            {showingROI && agents.length > 0 && !drafts.length &&
              <Text variant="body-sm" tone="secondary">Only Orbit Managed agents can report ROI. Providers share activity only.</Text>}
            {STANDING_SECTIONS.map(({ label, icon, cloud, order }) => {
              const items = order(providers.filter(a => STANDING_SOURCES[a.source].cloud === cloud))
              const unread = problems.filter(p => STANDING_SOURCES[p.source].cloud === cloud)
              return (items.length > 0 || unread.length > 0) && (
                <Section key={label} label={label} icon={icon} count={items.length} note={showingROI ? 'Activity only' : undefined}>
                  <ul className={styles.rows}>
                    {items.map(a => {
                      const summary = byAgent.get(a)!
                      if (!showingROI) return <AgentRow key={a.key} agent={a} now={cardNow} onOpen={actions.onOpen}
                        onGoTo={actions.onGoTo} summary={summary} inspect={choose} onDraft={cloud ? undefined : onDraft} />
                      return <li key={a.key}>
                        <button className={styles.providerActivity} onClick={() => choose(summary)}>
                          <span style={{ color: HOST_COLOR[a.provider] }} title={HOST[a.provider]}><HostMark provider={a.provider} size={15} /></span>
                          <strong title={a.name}>{a.name}</strong>
                          {activity(summary)}
                        </button>
                      </li>
                    })}
                    {unread.map(p => <li key={p.source}>
                      <Text variant="body-sm" tone="system-destructive">Couldn't read {STANDING_SOURCES[p.source].name}: {p.message}</Text>
                    </li>)}
                  </ul>
                </Section>
              )
            })}
            {showJobs && <Section label="Running now" icon={<ColumnIcon column="working" spin />} count={jobs.length}>
              <ul className={styles.rows}>
                {jobs.map(job => <RunningRow key={job.key} job={job} now={cardNow} onGoTo={actions.onGoTo} onViewShift={onViewShift && actions.onViewShift} />)}
              </ul>
            </Section>}
          </>}
        </div>
      </div>
      {!editing && (expanded ?
        <aside className={`${panel.panel} ${styles.panel}`} aria-label={current?.name ?? 'Assumptions'} key={current?.id ?? 'assumptions'}>
          <div className={`${panel.header} ${styles.panelHead}`}>
            {current?.external ? <HostMark provider={current.external.provider} size={16} /> :
              current ? orbitMark : <SlidersHorizontal size={16} />}
            <Text variant="body-emphasis-md" as="h2">{current?.name ?? 'Assumptions'}</Text>
            {current?.draft && <ManageButton onClick={() => { select(null); managed.edit(current.draft!) }} />}
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<PanelRightClose />} aria-label="Close panel"
              onClick={() => { select(null); showAssumptions(false) }} />
          </div>
          {current ? <>
            {!current.external && <AgentSummary row={current} timeZone={timeZone} controls={controls} openRun={openRun}
              schedule={scheduleLabel(list.localSchedules?.[current.id])} assumptions={adjust} />}
            {current.external && <ul className={styles.rows}><AgentRow agent={current.external} now={cardNow} onOpen={actions.onOpen} onGoTo={actions.onGoTo} onDraft={onDraft} summary={current} detail /></ul>}
            {current.external && <Text as="div" variant="body-sm" tone="secondary">Provider history includes activity only. Time saved and cost are unavailable.</Text>}
          </> : <Assumptions controls={controls} rows={drafts} />}
        </aside> :
        <div className={rail.rail}>
          <Button hierarchy="ghost" size="xs" iconOnly startIcon={<PanelRightOpen />} aria-label="Show assumptions" title="Show assumptions" onClick={adjust} />
        </div>)}
    </div>
  )
}

function Section({ label, icon, count, note, children }: { label: string; icon: ReactNode; count: number; note?: string; children: ReactNode }) {
  return (
    <section aria-label={label} className={styles.section}>
      <ColumnHead icon={icon} label={label} count={count} note={note} className={styles.columnHead} />
      {children}
    </section>
  )
}
