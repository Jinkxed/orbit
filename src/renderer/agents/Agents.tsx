import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { CalendarClock, Cloud, RefreshCw } from 'lucide-react'
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { STANDING_SOURCES } from '../../shared/standing'
import type { StandingAgent, StandingList, StandingProblem } from '../../shared/standing'
import { ColumnHead, ColumnIcon } from '../board/status'
import { useLandOn } from '../state/useFocusFlash'
import type { LandOn } from '../state/useFocusFlash'
import { AgentRow, RunningRow } from './AgentRow'
import styles from './Agents.module.css'
import type { RunningJob } from './running'

export interface AgentsProps {
  /** Standing agents and unreadable sources, in main's order; null until the first read. */
  standing: StandingList | null
  /** Why the last read failed and why the latest refresh failed, each a line; empty when neither did. */
  errors: string[]
  /** Background jobs running now across the board's sessions (runningNow). */
  running: RunningJob[]
  now: number
  /** Fetches the cloud sources again, replacing a fetch still running. */
  onRefresh(): Promise<unknown>
  /** Opens a standing agent, or one of its runs, in its app or on the web; rejects with why. */
  onOpen(key: string, runId?: string): Promise<unknown>
  /** Shows a session in Orbit: a running job's, or a standing agent's that is one (StandingAgent.session). */
  onGoTo(target: Pick<RunningJob, 'ref'>): void
  /** Shows a shift worker's shift on the Shifts tab (View shift on its row). */
  onViewShift?(shiftId: string): void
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
  { label: 'Scheduled', icon: <CalendarClock size={14} aria-hidden className={styles.quietIcon} />, cloud: false, order: (rows: StandingAgent[]) => rows },
  {
    label: 'In the cloud',
    icon: <Cloud size={14} aria-hidden className={styles.quietIcon} />,
    cloud: true,
    order: (rows: StandingAgent[]) => rows.sort((a, b) => lastRunAt(b) - lastRunAt(a)),
  },
]

/**
 * The Agents tab: what runs for Chad without him. Scheduled (standing agents with a schedule), In the cloud (cloud runs,
 * which have none), and Running now (every background job on the board's sessions, and each shift worker at work). Each section hides
 * when empty; a source that could not be read says so in its
 * section's place; with nothing at all, one quiet line. The tab manages nothing: Open reaches each provider's app, or
 * the agent's session in Orbit when it is one (the dot).
 */
export function Agents({ standing, errors, running, now, onRefresh, onOpen, onGoTo, onViewShift, focus = null, onFocused }: AgentsProps) {
  const pageRef = useRef<HTMLDivElement>(null)
  useLandOn(pageRef, focus, standing !== null, onFocused)
  // A click while a refresh runs asks again (main stops a fetch that hangs and starts anew); the spinner follows the
  // latest request alone, so one it replaced cannot stop it early.
  const [refreshing, setRefreshing] = useState(false)
  const refreshes = useRef(0)
  const refresh = () => {
    const asked = ++refreshes.current
    setRefreshing(true)
    const settled = () => asked === refreshes.current && setRefreshing(false)
    void onRefresh().then(settled, settled)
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
        <HoverTooltip content="Refresh" focusable={false}>
          <Button
            hierarchy="ghost"
            size="xs"
            iconOnly
            startIcon={<RefreshCw className={refreshing ? styles.spinning : undefined} />}
            aria-label="Refresh agents"
            aria-busy={refreshing}
            onClick={refresh}
          />
        </HoverTooltip>
      </div>
      {errors.map((error) => (
        <Text key={error} variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      ))}
      {empty && (
        <Text variant="body-sm" tone="tertiary">
          Nothing is scheduled or running.
        </Text>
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
  )
}

/** A titled list, as Tasks' sections are: the board's column head, the rows, and a line for each unreadable source. */
function Section({ label, icon, count, problems, children }: { label: string; icon: ReactNode; count: number; problems: StandingProblem[]; children: ReactNode }) {
  return (
    <section aria-label={label} className={styles.section}>
      <ColumnHead icon={icon} label={label} count={count} />
      <ul className={styles.rows}>
        {children}
        {problems.map((p) => (
          <li key={p.source} className={styles.problem}>
            <Text variant="body-sm" tone="system-destructive">
              Couldn't read {STANDING_SOURCES[p.source].name}: {p.message}
            </Text>
          </li>
        ))}
      </ul>
    </section>
  )
}
