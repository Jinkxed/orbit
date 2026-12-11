import { Button, HoverTooltip, Tag, Text, VisuallyHidden } from '@orbit/design-system'
import { ArrowRight, ArrowUpRight, ChevronRight, CircleMinus, CircleX } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { formatElapsed } from '../../shared/jobs'
import type { AgentRun, AgentRunResult, StandingAgent } from '../../shared/standing'
import { scheduleInWords } from '../../shared/standing'
import { formatWhen } from '../../shared/status'
import { HOST, HostMark } from '../board/brands'
import boardStyles from '../board/Board.module.css'
import { STATUS_LOOK } from '../board/look'
import { useAction } from '../state/useAction'
import styles from './Agents.module.css'
import type { RunningJob } from './running'
import { agoWords, nextWords } from './words'

/**
 * Each run result's mark, in the board's language: Working's spinning arc in blue, Needs you's triangle in amber, a
 * finished run's check in Done's green, a failure's cross in the system's red, and a skip in slate.
 */
export const RESULT_LOOK: Record<AgentRunResult, { Icon: LucideIcon; color: string; label: string }> = {
  running: { ...STATUS_LOOK.working, label: 'Running' },
  'needs-you': { ...STATUS_LOOK.needs_you, label: 'Needs you' },
  ok: { ...STATUS_LOOK.done, label: 'Done' },
  failed: { Icon: CircleX, color: 'var(--fg-system-destructive)', label: 'Failed' },
  skipped: { Icon: CircleMinus, color: 'var(--status-ready)', label: 'Skipped' },
}

/** A run result's mark, decorative unless `spoken` (then its word is read out). */
function ResultMark({ result, spoken = false }: { result: AgentRunResult; spoken?: boolean }) {
  const { Icon, color, label } = RESULT_LOOK[result]
  return (
    <>
      <Icon size={14} color={color} aria-hidden className={result === 'running' ? boardStyles.spin : boardStyles.statusIcon} />
      {spoken && <VisuallyHidden>{label}</VisuallyHidden>}
    </>
  )
}

/** A run still going, in its cell: Working's spinning arc and "Running 12m" ("Running" while its start is unknown). */
function RunningCell({ startedAt, now, title }: { startedAt: string | null; now: number; title?: string }) {
  const elapsed = formatElapsed(startedAt, now)
  return (
    <span className={styles.result} title={title}>
      <ResultMark result="running" />
      <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip}>
        {elapsed ? `Running ${elapsed}` : 'Running'}
      </Text>
    </span>
  )
}

/**
 * How a run ended, in its cell: a waiting run as the board's amber Needs you chip, a running one as RunningCell, a
 * failure or skip by name, and a finished one by its mark alone; each with how long ago, unless `ago` is off (a run
 * listed under its agent, whose time leads its line). A running run is timed only when `started` (its source records
 * when it started); a source known as of a fetch records its last update there, so it reads "Running" alone.
 */
function RunResult({ run, now, started, ago = true }: { run: AgentRun; now: number; started: boolean; ago?: boolean }) {
  const { label } = RESULT_LOOK[run.result]
  const title = ago ? formatWhen(run.at, now) : undefined
  if (run.result === 'running') return <RunningCell startedAt={started ? run.at : null} now={now} title={title} />
  const when = ago ? agoWords(run.at, now) : null
  if (run.result === 'needs-you') {
    return (
      <span className={styles.result}>
        <Tag color="warning">{label}</Tag>
        {when && (
          <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip}>
            {when}
          </Text>
        )}
      </span>
    )
  }
  const words = run.result === 'ok' ? (when ?? label) : [label, when].filter(Boolean).join(' ')
  return (
    <span className={styles.result} title={title}>
      <ResultMark result={run.result} spoken={run.result === 'ok' && ago} />
      <Text variant="body-sm" tone={run.result === 'failed' ? 'secondary' : 'tertiary'} as="span" className={styles.clip}>
        {words}
      </Text>
    </span>
  )
}

/** The out-arrow that opens something in its app or on the web, as a card's does; its column holds its place without it. */
function OpenButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick(): void }) {
  return (
    <HoverTooltip content="Open" focusable={false} className={styles.action}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowUpRight />} aria-label={label} disabled={disabled} onClick={onClick} />
    </HoverTooltip>
  )
}

/** The arrow that goes to a session in Orbit, as Running now's rows have it. */
function GoToButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <HoverTooltip content="Go to session" focusable={false} className={styles.action}>
      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowRight />} aria-label={label} onClick={onClick} />
    </HoverTooltip>
  )
}

/**
 * One standing agent on one line, its cells in the page's columns: the brand mark and name, the schedule in words, On or
 * Paused, the last run's result and time, the next run (or how old Orbit's knowledge of it is), and Open when it
 * opens (an agent that is a session in Orbit goes to it there instead). Clicking the name unfolds its recent runs under
 * it, each with its time, result and Open. A failed Open shows why under the row.
 */
export function AgentRow({
  agent,
  now,
  onOpen,
  onGoTo,
}: {
  agent: StandingAgent
  now: number
  onOpen(key: string, runId?: string): Promise<unknown>
  onGoTo(target: Pick<RunningJob, 'ref'>): void
}) {
  const [open, setOpen] = useState(false)
  const { run, busy, error } = useAction()
  // One run is the row's own last run: unfolding would only repeat it.
  const folds = agent.runs.length > 1
  const asOf = agent.freshness.kind === 'as-of' ? agent.freshness.at : null
  const paused = agent.enabled === false
  const name = (
    <>
      <span className={styles.mark} title={HOST[agent.provider]}>
        <HostMark provider={agent.provider} />
      </span>
      <Text variant="body-md" as="span" tone={paused ? 'tertiary' : 'primary'} className={styles.clip} title={agent.name}>
        {agent.name}
      </Text>
    </>
  )
  return (
    <li className={styles.row} aria-label={agent.name} data-state={agent.state} data-land-key={agent.key}>
      <div className={styles.line}>
        {folds ? (
          <button type="button" className={styles.toggle} aria-expanded={open} aria-label={`Runs of ${agent.name}`} onClick={() => setOpen(!open)}>
            <ChevronRight size={14} aria-hidden className={open ? styles.chevronOpen : styles.chevron} />
            {name}
          </button>
        ) : (
          <span className={styles.toggle}>
            <span />
            {name}
          </span>
        )}
        <Cell>{agent.schedule !== null && <span title={agent.schedule}>{scheduleInWords(agent.schedule)}</span>}</Cell>
        <Cell>{agent.enabled !== null && (paused ? 'Paused' : 'On')}</Cell>
        <span className={styles.cell}>
          {agent.lastRun ? (
            <RunResult run={agent.lastRun} now={now} started={asOf === null} />
          ) : (
            <Text variant="body-sm" tone="tertiary" as="span">
              Not run yet
            </Text>
          )}
        </span>
        <Cell>
          {asOf ? (
            <span title={agent.nextRunAt ? `Next run ${formatWhen(agent.nextRunAt, now)}` : undefined}>as of {agoWords(asOf, now)}</span>
          ) : (
            agent.nextRunAt && `Next ${nextWords(agent.nextRunAt, now)}`
          )}
        </Cell>
        {agent.session ? (
          <GoToButton label={`Go to ${agent.name}`} onClick={() => onGoTo({ ref: agent.session! })} />
        ) : agent.opens ? (
          <OpenButton label={`Open ${agent.name}`} disabled={busy} onClick={() => void run(() => onOpen(agent.key))} />
        ) : (
          <span />
        )}
      </div>
      {open && (
        <ul className={styles.runs} aria-label={`Recent runs of ${agent.name}`}>
          {agent.runs.map((r) => (
            <li key={r.id} className={styles.line}>
              <Text variant="body-sm" tone="tertiary" as="span" className={styles.runTime}>
                {formatWhen(r.at, now)}
              </Text>
              <span />
              <span />
              <span className={styles.cell}>
                <RunResult run={r} now={now} started={asOf === null} ago={false} />
              </span>
              <span />
              {r.opens ? (
                <OpenButton label={`Open the run of ${formatWhen(r.at, now)}`} disabled={busy} onClick={() => void run(() => onOpen(agent.key, r.id))} />
              ) : (
                <span />
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.rowError}>
          {error}
        </Text>
      )}
    </li>
  )
}

/** A quiet cell of the row: small tertiary text, cut with an ellipsis when it does not fit. */
function Cell({ children }: { children: ReactNode }) {
  return (
    <Text variant="body-sm" tone="tertiary" as="span" className={`${styles.cell} ${styles.clip}`}>
      {children}
    </Text>
  )
}

/**
 * One background job running now, on the same columns: the brand mark and the job's name with its session (over the
 * schedule's and switch's columns, which a job has none of), then "Running 12m", and the arrow that goes to the session
 * in Orbit. The session's title goes there too. A shift item's session reads "Night shift in X", what the item is doing
 * in place of the time, and View shift.
 */
export function RunningRow({ job, now, onGoTo, onViewShift }: { job: RunningJob; now: number; onGoTo(job: RunningJob): void; onViewShift?(shiftRunId: string): void }) {
  const shift = job.shift
  return (
    <li className={styles.row} aria-label={`${job.label} in ${job.session}`}>
      <div className={styles.line}>
        <span className={`${styles.toggle} ${styles.wide}`}>
          <span />
          <span className={styles.mark} title={HOST[job.provider]}>
            <HostMark provider={job.provider} />
          </span>
          <span className={styles.jobName}>
            <Text variant="body-md" as="span" tone="primary" className={styles.jobLabel} title={job.label}>
              {job.label}
            </Text>
            <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip}>
              in{' '}
              <button type="button" className={styles.session} title={job.session} onClick={() => onGoTo(job)}>
                {job.session}
              </button>
            </Text>
          </span>
        </span>
        <span className={styles.cell}>
          {shift ? (
            <span className={styles.result}>
              <ResultMark result="running" />
              <Text variant="body-sm" tone="tertiary" as="span" className={styles.clip}>
                {shift.state}
              </Text>
            </span>
          ) : (
            <RunningCell startedAt={job.startedAt} now={now} />
          )}
        </span>
        {shift && onViewShift ? (
          <span className={styles.cell}>
            <Button hierarchy="ghost" size="xs" onClick={() => onViewShift(shift.shiftRunId)}>
              View shift
            </Button>
          </span>
        ) : (
          <span />
        )}
        <GoToButton label={`Go to session ${job.session}`} onClick={() => onGoTo(job)} />
      </div>
    </li>
  )
}
