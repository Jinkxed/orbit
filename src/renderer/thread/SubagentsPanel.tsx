import { SearchButton } from '../search/SearchButton'
import { Button, Text, useHoverTooltip } from '@orbit/design-system'
import { PanelRightClose, PanelRightOpen, Split } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { activityAt, isLive, rowTitle, type Placement, type SessionFamily } from '../../shared/outside'
import { subagentsOfJob, SUBAGENTS_IDLE_POLL_MS, SUBAGENTS_POLL_MS, type Subagent, type SubagentStatus } from '../../shared/subagents'
import { sessionKey, type SessionRef } from '../../shared/thread'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import type { BackgroundJob, OrbitBridge, Provider, StatusKind } from '../../shared/types'
import { STATUS_LABEL } from '../board/look'
import { StatusIcon } from '../board/status'
import { inertWhen } from '../inert'
import { Covered, useCovered } from '../state/covered'
import { Breadcrumb, type Crumb } from '../tabs/Breadcrumb'
import { usePollWhileShown } from '../state/usePollWhileShown'
import { useNow } from '../state/useNow'
import { keep } from '../state/useOrbit'
import { ConversationPanel, type ConversationPanelProps, type PanelGroup, type PanelRow } from './ConversationPanel'
import { ReadOnlyConversationView } from './ConversationView'
import { LiveStatus } from './LiveStatus'
import { stepLine } from './toolViews'
import type { JobOpener } from './TaskList'
import styles from './SubagentsPanel.module.css'

/** How often the rows' "ago" times move on. */
const AGO_TICK_MS = 30_000

/** Each status as a board status icon, and what the row says when it is no longer at work. */
const LOOK: Record<SubagentStatus, { look: StatusKind; line: string | null }> = {
  working: { look: 'working', line: null },
  finished: { look: 'done', line: null },
  stopped: { look: 'ready', line: 'Stopped' },
  unfinished: { look: 'ready', line: "Didn't finish" },
}

/** What marks a side session's row among subagents' (ConversationPanel's row mark). */
const SIDE_MARK = { icon: <Split size={12} aria-hidden />, label: 'Side session' }
/** No side sessions (SessionSubagents' `sides` when absent). */
const NO_SIDES: SessionFamily['children'] = []
/** A side session's row id: apart from its subagents' ids, which are the agents' own. */
const SIDE = 'side:'

/** A side session's status as a panel row shows it, from where its card would place it. */
function sideLook({ column, unseen, done }: Pick<Placement, 'column' | 'unseen' | 'done'>): StatusKind {
  if (column === 'needs_you' || column === 'working') return column
  if (done) return 'done'
  return unseen ? 'ready_to_review' : 'ready'
}

/** A side session as a panel row: its status, name, age and, while its turn runs, its latest step; marked as a side session. */
const sideRow = ({ row, placement }: SessionFamily['children'][number]): PanelRow => ({
  id: SIDE + row.id,
  title: rowTitle(row),
  look: sideLook(placement),
  lastActivityAt: activityAt(row),
  latestLine: isLive(placement) ? (stepLine(row.provider, row.step ?? null, true)?.line ?? null) : null,
  mark: SIDE_MARK,
})

const rowOf = (provider: Provider) => (s: Subagent): PanelRow => ({
  id: s.id,
  title: s.workflowRunId ? `${s.workflowRunId}: ${s.name}` : s.name,
  look: LOOK[s.status].look,
  lastActivityAt: s.lastActiveAt,
  latestLine: s.status === 'working' ? (stepLine(provider, s.step, true)?.line ?? null) : LOOK[s.status].line,
})

/**
 * A session's subagents, read again while its view can be seen (quickly while one works); null until first read, and
 * while `reads` is off (nothing is polled then). A new session's are read afresh, never shown with another's.
 */
function useSubagents(bridge: OrbitBridge, session: SessionRef, reads: boolean): Subagent[] | null {
  const { type, id } = session
  const key = sessionKey(session)
  // Held with the session they were read for, so another session's never show while its own are read.
  const latest = useRef(0)
  const [held, setHeld] = useState<{ key: string; agents: Subagent[] } | null>(null)
  // Leaving clears the snapshot even when the next session's first read never settles.
  if (held && (held.key !== key || !reads)) setHeld(null)
  // A new object for the same session is no new read; a read that finds nothing new changes nothing.
  const read = useCallback(async () => {
    const request = ++latest.current
    const next = await bridge.sessions.subagents({ type, id } as SessionRef)
    // A read that failed says nothing of them: what was shown stays.
    if (!next) throw new Error('Subagent list unavailable')
    if (latest.current !== request) return
    setHeld((last) => {
      const previous = last?.key === key ? last.agents : undefined
      const agents = keep(previous, next)
      return agents === previous ? last : { key, agents }
    })
  }, [bridge, type, id, key])
  const agents = held?.key === key ? held.agents : null
  const working = !!agents?.some((s) => s.status === 'working')
  usePollWhileShown(reads ? read : null, working ? SUBAGENTS_POLL_MS : SUBAGENTS_IDLE_POLL_MS)
  return reads ? agents : null
}

export interface SessionSubagentsProps {
  bridge: OrbitBridge
  /** The session on screen (the top one or a side session): whose subagents are read and open over it. */
  session: SessionRef
  /** A new explicit visit, even to the same session, closes a subagent over it. */
  visit?: object | null
  familyKey?: string
  /** The shared preference. Null follows this family's automatic display rules. */
  sidebarOpen: boolean | null
  onSidebarOpenChange(open: boolean): void
  /** Its agent, once known; one whose subagents Orbit does not read (PROVIDER_TRAITS) has none read. */
  provider: Provider | null
  /** The parent has its own status, independent of any child waiting for input. */
  topSession?: Pick<SessionFamily, 'row' | 'ownPlacement'> | null
  /** The top session's side sessions, at any depth (its card's), as rows beside its subagents; absent: none. */
  sides?: SessionFamily['children'] | undefined
  /** A side session just started and not listed yet, shown as working until it is; absent or null: none. */
  pending?: { id: string; title: string } | null
  /** The side session on screen; absent or null while the top session is. */
  activeSideId?: string | null
  /**
   * The session's breadcrumb (Home > its top session > the side session on screen) and where it shows; absent: none. With
   * a subagent open it goes one level further: the subagent's name, and the session's own level a link that closes it.
   */
  breadcrumb?: { levels: readonly Crumb[]; into: HTMLElement | null }
  /** Shows a side session by id, or the top session (null), in the main area with its composer; needed with `sides`. */
  onShowSession?(id: string | null): void
  /**
   * The session on screen's own view, given a way to open a background job's subagent here (TaskList's rows). It stays
   * mounted while a subagent is open, so its composer keeps what was typed and it keeps its place.
   */
  children(openJob: JobOpener | undefined): ReactNode
}

/** What the panel is called, by what it lists: "Subagents", "Side sessions", or both. */
function panelName(sides: boolean, agents: boolean): string {
  return sides && agents ? 'Side sessions and subagents' : sides ? 'Side sessions' : 'Subagents'
}

/**
 * A session's family beside its view, laid out with related work on the right: the top session pinned as "Session" over a panel
 * of the conversations started under it, its side sessions and the subagents of the session on screen in one list,
 * grouped Needs you, Working, Idle (side sessions at rest, which can still be answered), then Finished (folded). A side
 * session opens its own view, composer and all, where the top session's was; a subagent opens read only over the
 * session on screen. An explicit toggle sets the shared preference through the caller. Until then, the panel opens for
 * side sessions or subagent activity. A session with neither shows its view alone.
 */
export function SessionSubagents({
  bridge,
  session,
  provider,
  visit,
  familyKey,
  sidebarOpen,
  onSidebarOpenChange,
  breadcrumb,
  topSession,
  sides = NO_SIDES,
  pending = null,
  activeSideId = null,
  onShowSession,
  children,
}: SessionSubagentsProps) {
  const agents = useSubagents(bridge, session, provider !== null && PROVIDER_TRAITS[provider].subagents)
  const covered = useCovered()
  // The subagent open, with the session it opened over: it closes when another of the family shows.
  const key = visit ?? sessionKey(session)
  const [opened, setOpened] = useState<{ over: object | string; id: string } | null>(null)
  if (opened && opened.over !== key) setOpened(null)
  const openId = opened?.over === key ? opened.id : null
  const setOpenId = useCallback((id: string | null) => setOpened(id === null ? null : { over: key, id }), [key])
  // Once opened automatically for work or a job, keep showing the list as its subagents finish.
  const [autoOpen, setAutoOpen] = useState(false)
  if (!autoOpen && agents?.some((s) => s.status === 'working')) setAutoOpen(true)
  const hasSides = sides.length > 0 || pending !== null
  const hasAgents = !!agents && agents.length > 0
  // Keep first-seen order within each group so activity updates do not swap rows under the pointer.
  const [family, setFamily] = useState(familyKey)
  const firstSeen = useRef(new Map<string, number>())
  if (family !== familyKey) {
    setFamily(familyKey)
    setAutoOpen(false)
    firstSeen.current = new Map()
  }
  const { groups, side, subs } = useMemo(() => {
    const seen = firstSeen.current
    for (const c of sides) if (!seen.has(c.row.id)) seen.set(c.row.id, seen.size)
    const side = sides.toSorted((a, b) => seen.get(a.row.id)! - seen.get(b.row.id)!).map(sideRow)
    // The one just started, until its own row is listed.
    if (pending && !sides.some((c) => c.row.id === pending.id)) {
      side.push({ id: SIDE + pending.id, title: pending.title, look: 'working', lastActivityAt: null, latestLine: null, mark: SIDE_MARK })
    }
    const subs = agents && provider ? agents.map(rowOf(provider)) : []
    const working = (r: PanelRow) => r.look === 'working'
    const groups: PanelGroup[] = [
      { label: 'Needs you', folded: false, rows: side.filter((r) => r.look === 'needs_you') },
      { label: 'Working', folded: false, rows: [...side.filter(working), ...subs.filter(working)] },
      // A side session at rest can still be answered, so it stays in view; one marked done folds away with finished subagents.
      { label: 'Idle', folded: false, rows: side.filter((r) => r.look === 'ready' || r.look === 'ready_to_review') },
      { label: 'Finished', folded: true, rows: [...side.filter((r) => r.look === 'done'), ...subs.filter((r) => !working(r))] },
    ]
    return { groups, side, subs }
  }, [agents, provider, sides, pending, familyKey])
  const open = openId !== null ? agents?.find((s) => s.id === openId) : undefined
  const any = hasSides || hasAgents
  // A job's row opens only once its subagent has been read. Read through a ref, so a new read does not re-render the
  // session's view for a new opener.
  const agentsNow = useRef(agents)
  agentsNow.current = agents
  const openJob = useCallback((job: BackgroundJob) => {
    const target = agentsNow.current && subagentsOfJob(agentsNow.current, job)[0]
    if (!target) return undefined
    return () => {
      setOpenId(target.id)
      setAutoOpen(true)
    }
  }, [setOpenId])
  // Opened from the session's own view, which then hides: focus goes to the subagent rather than being lost.
  const sessionRef = useRef<HTMLDivElement>(null)
  const subagentRef = useRef<HTMLDivElement>(null)
  const openKey = open?.id
  useEffect(() => {
    const active = document.activeElement
    if (openKey && (!active || active === document.body || sessionRef.current?.contains(active))) subagentRef.current?.focus()
  }, [openKey, open?.status])
  // A row: a side session (or the top, null) shows in the main area, closing any subagent; a subagent opens over it.
  const onOpen = (id: string | null) => {
    if (id !== null && !id.startsWith(SIDE)) return setOpenId(id)
    setOpenId(null)
    const sideId = id === null ? null : id.slice(SIDE.length)
    if (sideId !== activeSideId) onShowSession?.(sideId)
  }
  const shown = any && (sidebarOpen ?? (hasSides || open !== undefined || autoOpen))
  // Move focus to the replacement button only after an explicit toggle.
  const toggled = useRef(false)
  const toggleRef = useCallback((button: HTMLButtonElement | null) => {
    if (button && toggled.current) {
      toggled.current = false
      button.focus({ preventScroll: true })
    }
  }, [])
  const toggle = () => {
    toggled.current = true
    onSidebarOpenChange(!shown)
  }
  const selected = open?.id ?? (activeSideId !== null ? SIDE + activeSideId : null)
  const name = panelName(hasSides, hasAgents)
  const named = name.toLowerCase()
  // A subagent open goes one level further: the session it opened over closes it.
  const crumbs = breadcrumb && (open ? [...breadcrumb.levels.slice(0, -1), { label: breadcrumb.levels.at(-1)!.label, onOpen: () => setOpenId(null) }, { label: open.name }] : breadcrumb.levels)
  return (
    <div className={styles.layout} data-panel={shown ? 'open' : any ? 'closed' : undefined} data-subagent-open={open ? true : undefined}>
      {breadcrumb?.into && crumbs && createPortal(<Breadcrumb levels={crumbs} />, breadcrumb.into)}
      <div className={styles.conversation}>
        {/* Hidden, not unmounted, while a subagent is open: it keeps its scroll and draft, and does not count as seen. */}
        <div ref={sessionRef} className={styles.session} hidden={open !== undefined} {...inertWhen(open !== undefined)}>
          <Covered.Provider value={covered || open !== undefined}>{children(hasAgents ? openJob : undefined)}</Covered.Provider>
        </div>
        {open && provider && (
          <div ref={subagentRef} tabIndex={-1} className={styles.subagent} aria-label={`Subagent ${open.name}`} role="region">
            <SubagentConversation key={open.id} provider={provider} bridge={bridge} session={session} agent={open} />
          </div>
        )}
      </div>
      {shown ? (
        <SubagentsList
          key={familyKey}
          label={name}
          pinned={{ label: 'Session' }}
          groups={groups}
          empty={`No ${named}`}
          openId={selected}
          onOpen={onOpen}
          top={
            <>
              <SearchButton scope={{
                parent: topSession ? rowTitle(topSession.row) : breadcrumb?.levels.at(-1)?.label ?? 'Session',
                rows: [...side, ...subs],
                open: onOpen,
              }} />
              <Button
                hierarchy="ghost"
                size="xs"
                startIcon={<PanelRightClose />}
                iconOnly
                aria-label={`Hide ${named}`}
                title={`Hide ${named}`}
                ref={toggleRef}
                onClick={toggle}
              />
            </>
          }
        />
      ) : (
        any && (
          <div className={styles.rail}>
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<PanelRightOpen />} aria-label={`Show ${named}`} ref={toggleRef} onClick={toggle} />
            <nav aria-label={name} className={styles.icons}>
              {topSession && (
                <SessionIcon title={rowTitle(topSession.row)} look={sideLook(topSession.ownPlacement)} current={selected === null} onClick={() => onOpen(null)} />
              )}
              {railRows(groups, selected).map((row, index) => (
                <SessionIcon key={row.id} title={row.title} look={row.look} detail={row.latestLine} current={selected === row.id} index={index} onClick={() => onOpen(row.id)} />
              ))}
            </nav>
          </div>
        )
      )}
    </div>
  )
}

/** Keep the panel's order and every side session, but only working or open subagents. */
function railRows(groups: PanelGroup[], selected: string | null) {
  const visible: PanelRow[] = []
  for (const group of groups) {
    for (const row of group.rows) {
      if (row.id.startsWith(SIDE) || row.look === 'working' || row.id === selected) visible.push(row)
    }
  }
  return visible
}

function SessionIcon({ title, look, detail, current, index, onClick }: Pick<PanelRow, 'title' | 'look'> & {
  detail?: string | null
  current: boolean
  index?: number
  onClick(): void
}) {
  const state = look === 'ready' ? detail ?? 'Idle' : look === 'ready_to_review' ? 'Idle · New output' : STATUS_LABEL[look]
  const label = `${title} · ${state}`
  const { trigger, tooltip } = useHoverTooltip<HTMLButtonElement>(label, { placement: 'left', describes: false, triggerIndex: index })
  useEffect(() => {
    if (current) trigger.ref.current?.scrollIntoView?.({ block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions)
  }, [current, index, trigger.ref])
  return (
    <button {...trigger} type="button" className={styles.icon} aria-label={label} aria-current={current || undefined} onClick={onClick}>
      <StatusIcon status={look} size={16} />
      {tooltip}
    </button>
  )
}

/** The panel with its own clock for the rows' "ago" times, so the tick re-renders the rows and not the session's view. */
function SubagentsList(props: Omit<ConversationPanelProps, 'now'>) {
  return <ConversationPanel {...props} now={useNow(AGO_TICK_MS)} />
}

interface SubagentConversationProps {
  provider: Provider
  bridge: OrbitBridge
  session: SessionRef
  agent: Subagent
}

/** A subagent's conversation, read only, with a note saying it cannot be answered from here. */
function SubagentConversation({ provider, bridge, session, agent }: SubagentConversationProps) {
  const { id } = agent
  const { type, id: sessionId } = session
  const read = useCallback(
    async (cursor: string | null) => {
      const page = await bridge.sessions.subagentPage({ type, id: sessionId } as SessionRef, id, cursor)
      if (!page) throw new Error('Could not read this subagent’s conversation.')
      return page
    },
    [bridge, type, sessionId, id],
  )
  const working = agent.status === 'working'
  return (
    <ReadOnlyConversationView
      bridge={bridge}
      provider={provider}
      read={read}
      everyMs={working ? SUBAGENTS_POLL_MS : SUBAGENTS_IDLE_POLL_MS}
      // Read once more as it stops, so its last words show at once rather than at the next slow read.
      readAgainOn={agent.status}
      title={agent.name}
      meta={agent.workflowRunId ? `Subagent in workflow ${agent.workflowRunId}` : 'Subagent'}
      live={working && <LiveStatus provider={provider} step={agent.step ?? { tool: null, text: null }} />}
      note={
        <Text variant="body-sm" tone="tertiary" as="p" className={styles.note}>
          This conversation is read-only.
        </Text>
      }
    />
  )
}
