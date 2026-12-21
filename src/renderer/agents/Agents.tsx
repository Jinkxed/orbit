import { SearchButton } from '../search/SearchButton'
import type { OrbitBridge } from '../../shared/types'
import { ManagedAgents } from './ManagedAgents'
import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { CalendarClock, Cloud, RefreshCw } from 'lucide-react'
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { STANDING_SOURCES } from '../../shared/standing'
import type { StandingAgent, StandingList, StandingProblem } from '../../shared/standing'
import { errorMessage } from '../../shared/errors'
import boardStyles from '../board/Board.module.css'
import { ColumnHead, ColumnIcon } from '../board/status'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { AgentRow, RunningRow } from './AgentRow'
import styles from './Agents.module.css'
import type { RunningJob } from './running'

export interface AgentsProps {
  onNew?: () => void
  bridge?: Pick<OrbitBridge, 'portable' | 'onChange'>
  /** Standing agents and unreadable sources, in main's order; null until the first read. */
  standing: StandingList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** Background jobs running now across the board's sessions (runningNow). */
  running: RunningJob[]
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
  { label: 'Scheduled', icon: <CalendarClock size={14} aria-hidden color="var(--status-recent)" />, cloud: false, order: (rows: StandingAgent[]) => rows },
  {
    label: 'In the cloud',
    icon: <Cloud size={14} aria-hidden color="var(--fg-accent-blue)" />,
    cloud: true,
    order: (rows: StandingAgent[]) => rows.sort((a, b) => lastRunAt(b) - lastRunAt(a)),
  },
]

/**
 * The Agents tab: what runs for Chad without him. Scheduled (standing agents with a schedule), In the cloud (cloud runs,
 * which have none), and Running now (every background job on the board's sessions, and each shift worker at work). Each section hides
 * when empty; a source that could not be read says so in its
 * section's place; with nothing at all, one quiet line. Local drafts are managed separately. Open reaches each provider's app, or
 * the agent's session in Orbit when it is one (the dot).
 */
export function Agents({ bridge, onNew, standing, errors, running, now, onRefresh, onOpen, onGoTo, onViewShift, focus = null, onFocused }: AgentsProps) {
  const pageRef = useRef<HTMLDivElement>(null)
  useLandOn(pageRef, focus, standing !== null, onFocused)
  // A click while a refresh runs asks again (main stops a fetch that hangs and starts anew); the spinner follows the
  // latest request alone, so one it replaced cannot stop it early.
  const [refreshing, setRefreshing] = useState(false)
  const [refreshErrors, setRefreshErrors] = useState<string[]>([])
  const refreshes = useRef(0)
  const refreshManaged = useRef<() => Promise<void>>(null)
  const refresh = async () => {
    const asked = ++refreshes.current
    setRefreshing(true)
    const [tab, managed] = await Promise.allSettled([
      (async () => onRefresh())(),
      refreshManaged.current?.(),
    ])
    if (asked !== refreshes.current) return
    const nextErrors = tab.status === 'fulfilled' ? tab.value ?? [] : [errorMessage(tab.reason)]
    setRefreshErrors(managed.status === 'rejected' ? [...nextErrors, errorMessage(managed.reason)] : nextErrors)
    setRefreshing(false)
  }
  const agents = standing?.agents ?? []
  const problems = standing?.problems ?? []
  const empty = standing !== null && agents.length === 0 && problems.length === 0 && running.length === 0

  return (
    <div ref={pageRef} className={styles.page}>
      <div className={styles.head}>
        <Text variant="heading-h3" as="h1">
          Agents
        </Text>
        <SearchButton scope="agents" />
        <HoverTooltip content="Refresh" focusable={false}>
          <Button
            hierarchy="ghost"
            size="xs"
            iconOnly
            startIcon={<RefreshCw className={refreshing ? boardStyles.spin : undefined} />}
            aria-label="Refresh agents"
            aria-busy={refreshing}
            onClick={() => void refresh()}
          />
        </HoverTooltip>
      </div>
      {[...new Set([...errors, ...refreshErrors])].map((error) => (
        <Text key={error} variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ))}
      {empty && !bridge?.portable?.managed && (
        <Text variant="body-sm" tone="tertiary">
          Nothing is scheduled or running.
        </Text>
      )}
      <div className={styles.columns}>
        {bridge?.portable && (
          <ManagedAgents
            onNew={onNew}
            api={bridge.portable}
            onChange={bridge.onChange}
            refreshRef={refreshManaged}
            openRun={(id) => onGoTo({ ref: { type: 'run', id } })}
          />
        )}
        {STANDING_SECTIONS.map(({ label, icon, cloud, order }) => {
          const rows = order(agents.filter((a) => STANDING_SOURCES[a.source].cloud === cloud))
          const unread = problems.filter((p) => STANDING_SOURCES[p.source].cloud === cloud)
          return (
            (rows.length > 0 || unread.length > 0) && (
              <Section key={label} label={label} icon={icon} count={rows.length} problems={unread}>
                {rows.map((a) => (
                  <AgentRow key={a.key} agent={a} now={now} onOpen={onOpen} onGoTo={onGoTo} />
                ))}
              </Section>
            )
          )
        })}
        {running.length > 0 && (
          <Section label="Running now" icon={<ColumnIcon column="working" spin />} count={running.length} problems={[]}>
            {running.map((job) => (
              <RunningRow key={job.key} job={job} now={now} onGoTo={onGoTo} onViewShift={onViewShift} />
            ))}
          </Section>
        )}
      </div>
    </div>
  )
}

/** A board column of agents, followed by any unreadable sources. */
function Section({ label, icon, count, problems, children }: { label: string; icon: ReactNode; count: number; problems: StandingProblem[]; children: ReactNode }) {
  return (
    <section aria-label={label} className={styles.section}>
      <ColumnHead icon={icon} label={label} count={count} className={styles.columnHead} />
      <ul className={styles.rows}>
        {children}
        {problems.map((p) => (
          <li key={p.source}>
            <Text variant="body-sm" tone="system-destructive">
              Couldn't read {STANDING_SOURCES[p.source].name}: {p.message}
            </Text>
          </li>
        ))}
      </ul>
    </section>
  )
}
