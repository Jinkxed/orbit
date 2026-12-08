import { Icon, Text, VisuallyHidden } from '@orbit/design-system'
import { ChevronRight, Repeat } from 'lucide-react'
import { useState } from 'react'
import { formatElapsed, jobLabel, writesOwnRecords } from '../../shared/jobs'
import { taskListLine, taskProgress, tasksSettled, type TaskStatus } from '../../shared/taskList'
import { plural } from '../../shared/text'
import type { SessionTasks } from '../../shared/thread'
import type { BackgroundJob } from '../../shared/types'
import { STATUS_LOOK } from '../board/look'
import { useNow } from '../state/useNow'
import { ToolKindIcon } from '../theme/icons'
import { StepLine } from './StepLine'
import styles from './TaskList.module.css'

/** Each step status in the board's status looks: Done's check, Working's spinning arc, Ready's empty circle. */
const STEP_LOOK: Record<TaskStatus, { look: (typeof STATUS_LOOK)[keyof typeof STATUS_LOOK]; label: string }> = {
  completed: { look: STATUS_LOOK.done, label: 'Done' },
  in_progress: { look: STATUS_LOOK.working, label: 'In progress' },
  pending: { look: STATUS_LOOK.ready, label: 'To do' },
}

const jobsLine = (n: number): string => `${plural(n, 'job', 'jobs')} running in background`

/** How often the jobs' elapsed times move on. */
const ELAPSED_TICK_MS = 5_000

/** The word a screen reader says for each kind of job. */
const KIND_LABEL: Record<BackgroundJob['kind'], string> = { agent: 'Agent', shell: 'Command', loop: 'Loop', workflow: 'Workflow' }

/** What a job is, as its row shows it: an icon, and the word a screen reader says for it. */
const JobKind = ({ kind }: { kind: BackgroundJob['kind'] }) => (
  <>
    {kind === 'loop' ? (
      <Icon icon={<Repeat />} size="xs" className={styles.loopIcon} />
    ) : (
      <ToolKindIcon kind={writesOwnRecords(kind) ? 'agent' : 'command'} size="xs" />
    )}
    <VisuallyHidden>{KIND_LABEL[kind]}</VisuallyHidden>
  </>
)

/** A running agent's latest step in a thread's own words: its last tool call (icon, tool and target) or its last line. */
const JobActivity = ({ activity }: { activity: BackgroundJob['activity'] }) => (
  <StepLine provider="claude" step={activity} className={styles.activity} lineClassName={styles.line} />
)

/**
 * The background jobs a session runs, one row each: what it is (an agent, a command or a loop), its name, how long it
 * has run, and under it a running agent's latest step. The list is named by its count for screen readers.
 */
function JobList({ jobs }: { jobs: BackgroundJob[] }) {
  const now = useNow(ELAPSED_TICK_MS)
  return (
    <ul className={styles.jobs} aria-label={jobsLine(jobs.length)}>
      {jobs.map((job) => {
        const elapsed = formatElapsed(job.startedAt, now)
        const name = jobLabel(job)
        return (
          <li key={job.id} className={styles.job} data-kind={job.kind}>
            <span className={styles.jobHead}>
              <JobKind kind={job.kind} />
              <Text variant="body-xs" tone="secondary" as="span" className={styles.line} title={name}>
                {name}
              </Text>
              {elapsed && (
                <Text variant="body-xs" tone="tertiary" as="span" className={styles.elapsed}>
                  {elapsed}
                </Text>
              )}
            </span>
            <JobActivity activity={job.activity} />
          </li>
        )
      })}
    </ul>
  )
}

/**
 * The session's task list, pinned above the composer as the Claude app pins it: one row per step with its mark,
 * done steps muted, and its background jobs listed under the step in progress. It folds to one line ("3 of 6 done:
 * <step>"). A list with every step done hides once the session's turn ends and no background job runs, unless Chad
 * opened it himself. A session that made no list but runs background jobs shows them alone, under "Running in
 * background".
 */
export function TaskList({ tasks }: { tasks: SessionTasks }) {
  // null: follow the list (open, hidden once settled); true or false: what Chad chose with the toggle.
  const [chosen, setChosen] = useState<boolean | null>(null)
  const { steps, turnOpen, jobs } = tasks
  if (steps.length === 0) {
    if (jobs.length === 0) return null
    return (
      <section aria-label="Background jobs" className={styles.tasks}>
        <Text variant="body-sm" tone="tertiary" as="p" className={styles.heading}>
          Running in background
        </Text>
        <JobList jobs={jobs} />
      </section>
    )
  }
  // The one rule for whether it shows: a settled list hides once nothing runs (turn ended, no background jobs).
  if (tasksSettled(steps) && !turnOpen && jobs.length === 0 && chosen !== true) return null
  const open = chosen ?? true
  // Jobs show once: under the first step in progress; with none in progress (a wrapped-up list kept open for them),
  // under the header.
  const jobsAt = jobs.length > 0 ? steps.findIndex((s) => s.status === 'in_progress') : -2
  const jobsUnderHeader = jobsAt === -1
  return (
    <section aria-label="Tasks" className={styles.tasks}>
      <button type="button" className={styles.toggle} aria-expanded={open} onClick={() => setChosen(!open)}>
        <ChevronRight size={14} aria-hidden className={open ? styles.chevronOpen : styles.chevron} />
        <Text variant="body-sm" tone="tertiary" as="span" className={styles.line}>
          {open ? taskProgress(steps) : taskListLine(steps)}
        </Text>
      </button>
      {jobsUnderHeader && (
        <div className={styles.headerJobs}>
          <JobList jobs={jobs} />
        </div>
      )}
      {open && (
        <ol className={styles.steps} aria-label="Task list">
          {steps.map((step, i) => {
            const { look, label } = STEP_LOOK[step.status]
            return (
              <li key={i} className={styles.step} data-status={step.status}>
                <look.Icon size={14} color={look.color} aria-hidden className={step.status === 'in_progress' ? styles.spin : styles.mark} />
                <VisuallyHidden>{label}</VisuallyHidden>
                <span className={styles.body}>
                  <Text variant="body-sm" tone={step.status === 'completed' ? 'tertiary' : 'primary'} as="span">
                    {step.text}
                  </Text>
                  {i === jobsAt && <JobList jobs={jobs} />}
                </span>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}
