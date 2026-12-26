import { createPortal } from 'react-dom'
import { Breadcrumb } from '../tabs/Breadcrumb'
import { rovingFocus } from '../tabs/rovingFocus'
import { AgentTemplates } from './AgentTemplates'
import type { PortableDefinition } from '../../shared/portableAgents'
import { useInvestigation, type Investigate } from './FailureDetails'
import { weekBounds } from '../../shared/schedule'
import { AgentSections, type OverviewCards } from './AgentGroups'
import { groupOf, sessionReader } from './overview'
import type { AgentCards } from './cardState'
import { ManageButton, ManagedCard } from './ManagedCard'
import type { OrbitBridge, OutsideRow, Provider } from '../../shared/types'
import { sessionCardKey } from '../../shared/board'
import type { SessionRef } from '../../shared/thread'
import { AgentFilters, matchesHost } from '../board/HostFilter'
import { HostMark, HOST_COLOR, HOST, OrbitManagedMark } from '../board/brands'
import { Assumptions, AgentSummary, Scorecard } from './Scorecard'
import { summarize, activity, useAssumptions, type Entry, type Summary } from './weekly'
import panel from '../thread/ConversationPanel.module.css'
import rail from '../thread/SubagentsPanel.module.css'
import { useManagedAgents, scheduleLabel, type useManagedList } from './ManagedAgents'
import { Button, HoverTooltip, Text, VisuallyHidden } from '@orbit/design-system'
import { RefreshCw, PanelRightClose, PanelRightOpen, SlidersHorizontal } from 'lucide-react'
import { useId, useImperativeHandle, useLayoutEffect, useCallback, useRef, useState, useEffect, useMemo } from 'react'
import type { ReactNode, Ref } from 'react'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { STANDING_SOURCES } from '../../shared/standing'
import type { StandingAgent, StandingList } from '../../shared/standing'
import { errorMessage } from '../../shared/errors'
import boardStyles from '../board/Board.module.css'
import { ColumnHead } from '../board/status'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import type { RunningJob, managedActivity } from './running'
import { AgentRow, RunningRow, SourceIcon, type DraftMigration } from './AgentRow'
import styles from './Agents.module.css'

const views = ['Overview', 'Templates', 'ROI'] as const
type AgentsView = typeof views[number]
const orbitMark = <OrbitManagedMark size={20} />

export interface AgentsProps {
  homeRef?: Ref<(after?: () => void) => void>
  trail?: HTMLElement | null
  blockedRef?: Ref<boolean>
  reviewRef?: Ref<(definition: PortableDefinition) => void>
  onInvestigate?: Investigate
  onDraft?: DraftMigration
  timeZone?: string
  bridge?: Pick<OrbitBridge, 'portable' | 'onChange' | 'calendarAgent'>
  /** Standing agents and unreadable sources, in main's order; null until the first read. */
  standing: StandingList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** Background jobs running now across the board's sessions (runningNow). */
  running: RunningJob[]
  byRun?: ReadonlyMap<string, OutsideRow>
  /** Indexed by the outside session's own id, including rows that share a board card with a run. */
  outsideRow?(id: string): OutsideRow | undefined
  byCard?: ReadonlyMap<string, OutsideRow>
  managedList?: ReturnType<typeof useManagedList>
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
  { label: '3rd Party Agents', cloud: false, order: (rows: StandingAgent[]) => rows },
  {
    label: 'In the cloud',
    cloud: true,
    order: (rows: StandingAgent[]) => rows.sort((a, b) => lastRunAt(b) - lastRunAt(a)),
  },
]

export function Agents({ bridge, homeRef, trail, reviewRef, blockedRef, onInvestigate, onDraft, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, standing, errors, running, byRun, outsideRow, byCard, managedWork, managedList, now, onRefresh, onOpen, onGoTo, onViewShift, focus = null, onFocused }: AgentsProps) {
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
  const [host, setHost] = useState<Provider | null>(null)
  const [native, setNative] = useState(false)
  const [view, setView] = useState<AgentsView>('Overview')
  const panelId = useId()
  const exitRef = useRef<(after?: () => void) => void>(null)
  const [selected, select] = useState<{ id: string; attempt?: string } | null>(null)
  const investigationAction = useInvestigation(onInvestigate)
  const panelRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (panelRef.current) panelRef.current.scrollTop = 0
  }, [selected])
  const [assumptions, showAssumptions] = useState(false)
  const start = useMemo(() => weekBounds(now, timeZone).start, [now, timeZone])
  const controls = useAssumptions(start)
  const reset = () => { setHost(null); setNative(false) }
  const [editorResult, setEditorResult] = useState<string>()
  const changeView = (v: AgentsView) => {
    select(null)
    setView(v)
    showAssumptions(false)
  }
  const overview = () => { reset(); changeView('Overview') }
  const home = () => {
    overview()
    if (focus) onFocused?.()
  }
  const managed = useManagedAgents(bridge, openRun, managedList, exitRef, blockedRef, investigationAction)
  const editing = !!managed.editor
  useImperativeHandle(homeRef, () => (after = home) => {
    if (exitRef.current) exitRef.current(after)
    else after()
  })
  useImperativeHandle(reviewRef, () => definition => {
    if (!bridge?.portable) throw new Error('Agent import is unavailable.')
    managed.review(definition)
    select(null)
    showAssumptions(false)
  })
  useEffect(() => {
    if (!editing) setEditorResult(undefined)
    else if (focus) setEditorResult(focus.key)
  }, [editing, focus])
  const reveal = !!focus
  useEffect(() => {
    if (focus && !editing) overview()
  }, [focus, editing])
  const managedTarget = focus && managed.list.drafts.find(d => d.id === focus.key)
  const awaitingDetails = focus && managedList?.attention[focus.key] && managedList.loading
  const groupTarget = focus?.key.startsWith('agent:')
  // An unconfigured draft may only be known once the portfolio arrives.
  const standingReady = standing !== null && (!managed.loading || (focus !== null && standing.agents.some(agent => agent.key === focus.key)))
  const overviewReady = !editing && view === 'Overview'
  const canLand = groupTarget ? overviewReady && !managed.loading && standing !== null
    : managedTarget ? overviewReady : standingReady
  useLandOn(pageRef, focus, !awaitingDetails && canLand, onFocused)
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
  const active = reveal ? 'Overview' : view
  const showingROI = active === 'ROI'
  const templates = active === 'Templates'
  const visible = (provider: Provider) => reveal || (!native && matchesHost(host, provider))
  const agents = editing ? standing?.agents.filter(a => a.key === (focus?.key ?? editorResult)) ?? []
    : templates ? [] : standing?.agents.filter(a => visible(a.provider)) ?? []
  const sourceErrors = editing || templates ? [] : standing?.problems.map(p => `Couldn't read ${STANDING_SOURCES[p.source].name}: ${p.message}`) ?? []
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
  const drafts = editing || templates ? [] : list.drafts.map(draft => summary({
    id: draft.id, name: draft.definition.name, draft, snapshot: list.portfolio?.[draft.id],
  })).filter(row => reveal || !host || (row.snapshot && matchesHost(host, row.snapshot.provider)))
  const byAgent = new Map(agents.map(external => [
    external, summary({ id: external.key, name: external.name, external }),
  ]))
  const current = selected && [...drafts, ...byAgent.values()].find(row => row.id === selected.id)
  useEffect(() => {
    if (selected && !current && standing && !managedList?.loading) select(null)
  }, [selected, current, standing, managedList?.loading])
  const name = managed.name ?? current?.name
  const backToList = () => {
    const focusTab = () => requestAnimationFrame(() => {
      pageRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
    })
    if (editing) exitRef.current?.(focusTab)
    else { select(null); focusTab() }
  }
  const expanded = !!current || assumptions
  const choose = useCallback((row: Summary) => {
    const latest = row.snapshot?.history[0]
    select({ id: row.id, attempt: latest?.outcome === 'failed' ? latest.id : undefined })
    showAssumptions(false)
  }, [])
  const adjust = () => { select(null); setView('ROI'); showAssumptions(true) }
  const readSessions = useMemo(() => sessionReader(cardNow), [cardNow])
  const sources = editing || templates ? [] : STANDING_SECTIONS.map(({ label, cloud, order }) => ({
    label, cloud, items: order(agents.filter(a => STANDING_SOURCES[a.source].cloud === cloud)),
  }))
  const [cardState] = useState<AgentCards>(() => new Map())
  const sessionRow = (ref?: SessionRef) => {
    if (!ref) return
    return ref.type === 'run' ? byRun?.get(ref.id) : outsideRow?.(ref.id)
  }
  function standingTickets(agent: StandingAgent) {
    if (agent.session) return sessionRow(agent.session)?.tickets
    // Only Codex app automations use the native thread ID as their run ID.
    if (agent.source === 'codex-app' && agent.provider === 'codex' && agent.lastRun?.id) {
      return byCard?.get(sessionCardKey('codex', agent.lastRun.id))?.tickets
    }
  }
  const cards: OverviewCards = { 'needs-you': [], running: [], ran: [], idle: [] }
  if (active === 'Overview' && !editing) {
    const covered = new Set(list.calendarDuplicates?.ids)
    const linked = managedWork?.running.length ? new Set<string>() : null
    for (const row of drafts.sort((a, b) => (b.snapshot?.history[0]?.at ?? 0) - (a.snapshot?.history[0]?.at ?? 0))) {
      const sessions = readSessions(row, byRun, managedWork?.active)
      if (linked) for (const session of sessions) linked.add(session.runId)
      const group = covered.has(row.id) ? 'idle' : groupOf(row, sessions)
      cards[group].push({
        id: row.id,
        card: <ManagedCard key={row.id} cards={cardState} sessions={sessions} group={group} row={row} selected={row === current}
          onGoTo={actions.onGoTo} edit={managed.edit} open={choose} controls={controls} now={cardNow} timeZone={timeZone}
          schedule={scheduleLabel(list.localSchedules?.[row.id])} />,
      })
    }
    for (const { items } of sources) {
      for (const agent of items) {
        const row = byAgent.get(agent)!
        cards[groupOf(row)].push({
          id: row.id,
          assistant: PROVIDER_TRAITS[agent.provider].oneConversation,
          card: <AgentRow key={agent.key} cards={cardState} agent={agent} now={cardNow} onOpen={actions.onOpen}
            onGoTo={actions.onGoTo} summary={row} inspect={choose} onDraft={onDraft}
            tickets={standingTickets(agent)} />,
        })
      }
    }
    const addJob = (job: RunningJob, managed = false) => {
      const row = sessionRow(job.ref)
      cards.running.push({
        card: <RunningRow key={job.key} job={job} managed={managed || (job.ref.type === 'run' && row?.startedByManagedAgent)}
          tickets={row?.tickets} now={cardNow} onGoTo={actions.onGoTo}
          onDraft={onDraft} onViewShift={onViewShift && actions.onViewShift} />,
      })
    }
    for (const job of running) {
      if (visible(job.provider)) addJob(job)
    }
    // A live conversation survives archive. Keep it reachable without duplicating agent cards.
    for (const job of managedWork?.running ?? []) {
      if (!linked?.has(job.ref.id) && (reveal || matchesHost(host, job.provider))) addJob(job, true)
    }
  }
  const empty = standing && !managedList?.loading && !drafts.length && !agents.length && !sourceErrors.length && !cards.running.length
  const result = editing && agents[0]
  return (
    <div ref={pageRef} className={`${rail.layout} ${styles.workspace}`} data-panel={expanded && !editing ? 'open' : 'closed'}>
      {trail && createPortal(<Breadcrumb levels={name
        ? [{ label: 'Agents', onOpen: backToList }, { label: name }]
        : [{ label: 'Agents' }]} />, trail)}
      <div className={styles.scroll}>
        <div className={styles.page} data-editing={editing || undefined}>
          <VisuallyHidden role="heading" aria-level={1}>Agents</VisuallyHidden>
          <div className={styles.head}>
            {!editing && <div role="tablist" aria-label="Agents view" className={styles.tabs} onKeyDown={rovingFocus}>
              {views.map(label => (label !== 'Templates' || bridge?.portable) && (
                <button key={label} id={panelId + label} role="tab" className={styles.tab}
                  aria-selected={active === label} aria-controls={panelId} tabIndex={active === label ? 0 : -1}
                  onClick={() => changeView(label)}>
                  <Text as="span" variant="body-emphasis-sm" tone="inherit">{label}</Text>
                </button>
              ))}
            </div>}
            <HoverTooltip content="Refresh" focusable={false}>
              <Button hierarchy="ghost" size="sm" iconOnly startIcon={<RefreshCw className={refreshing ? boardStyles.spin : undefined} />}
                aria-label="Refresh agents" aria-busy={refreshing} onClick={() => void refresh()} />
            </HoverTooltip>
            {!editing && <fieldset className={styles.filters} disabled={templates} aria-label="Agent filters"
              title={templates ? 'Templates work with any provider' : undefined}>
              <AgentFilters host={host} managed={native}
                setManagedOnly={next => { select(null); setNative(next) }}
                setHost={next => { select(null); setHost(next) }} />
            </fieldset>}
          </div>
          {[...new Set([...errors, ...refreshErrors, ...managed.errors, ...sourceErrors, ...(controls.failed ? ['Could not save assumptions on this device.'] : [])])].map(error =>
            <Text key={error} variant="body-sm" tone="system-destructive" role="alert">{error}</Text>)}
          {result && <ul className={styles.rows} aria-label="Search result">
            <AgentRow key={result.key} agent={result} now={cardNow} onOpen={actions.onOpen} onGoTo={actions.onGoTo}
              summary={byAgent.get(result)!} onDraft={onDraft} tickets={standingTickets(result)} />
          </ul>}
          {editing && managedTarget && <Text variant="body-sm" role="status">
            Close the editor to see {managedTarget.definition.name} in Overview.
          </Text>}
          {editor}
          {!editing && <div id={panelId} role="tabpanel" aria-labelledby={panelId + active} className={styles.content}>
            {templates ? <AgentTemplates choose={managed.chooseTemplate} /> : <>
              {empty && (host || native ? <Button hierarchy="ghost" onClick={reset}>No matching agents. Clear filters</Button>
                : <Text variant="body-sm" tone="tertiary">{showingROI ? 'No agents to measure this week.' : 'Nothing is scheduled or running.'}</Text>)}
              {!showingROI ? <AgentSections cards={cards} list={list} loading={managed.loading} /> : <>
                {drafts.length > 0 && <Section label="Orbit Managed" icon={orbitMark} count={drafts.length} note="Since Monday">
                  <Scorecard rows={drafts} select={choose} />
                </Section>}
                {agents.length > 0 && !drafts.length &&
                  <Text variant="body-sm" tone="secondary">Only Orbit Managed agents can report ROI. Providers show activity since Monday.</Text>}
                {sources.map(({ label, cloud, items }) => items.length > 0 && (
                  <Section key={label} label={label} icon={<SourceIcon cloud={cloud} />} count={items.length} note="Activity only">
                    <ul className={styles.rows}>
                      {items.map(a => {
                        const summary = byAgent.get(a)!
                        return <li key={a.key}>
                          <button className={styles.providerActivity} onClick={() => choose(summary)}>
                            <span style={{ color: HOST_COLOR[a.provider] }} title={HOST[a.provider]}><HostMark provider={a.provider} size={15} /></span>
                            <strong title={a.name}>{a.name}</strong>
                            {activity(summary)}
                          </button>
                        </li>
                      })}
                    </ul>
                  </Section>
                ))}
              </>}
            </>}
          </div>}
        </div>
      </div>
      {!editing && !templates && (expanded ?
        <aside ref={panelRef} className={`${panel.panel} ${styles.panel}`} aria-label={current?.name ?? 'Assumptions'} key={current?.id ?? 'assumptions'}>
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
              schedule={scheduleLabel(list.localSchedules?.[current.id])} assumptions={adjust}
              investigation={investigationAction} failureId={selected?.attempt} showFailure={attempt => select({ id: current.id, attempt })} />}
            {current.external && <ul className={styles.rows}><AgentRow agent={current.external} now={cardNow} onOpen={actions.onOpen}
              onGoTo={actions.onGoTo} onDraft={onDraft} summary={current} detail tickets={standingTickets(current.external)} /></ul>}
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
