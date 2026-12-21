import { Button, Text } from '@orbit/design-system'
import { ArrowUpRight } from 'lucide-react'
import type { ManagedOutcome, ManagedState } from '../../shared/managedRuns'
import { managedDate } from './ManagedScheduleFields'
import styles from './ManagedRunHistory.module.css'

const OUTCOME: Record<ManagedOutcome, string> = {
  quiet: 'No new Slack messages',
  filtered: 'No match in Slack',
  starting: 'Starting',
  handed_off: 'Handed off',
  completed: 'Parent turn completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

const LEGACY_OUTCOME: Record<NonNullable<ManagedState['lastAttempt']>, string> = {
  quiet: OUTCOME.quiet,
  filtered: OUTCOME.filtered,
  preparing: 'Preparing',
  sent: 'Sent to session',
  failed: 'Failed',
  interrupted: 'Interrupted',
}

export function ManagedRunHistory({ state, openRun }: {
  state: Pick<ManagedState, 'history' | 'timeZone' | 'lastAt' | 'lastAttempt'>
  openRun?: (id: string) => void
}) {
  if (!state.history.length) {
    if (state.lastAt === null || state.lastAttempt === null) return null
    return (
      <section className={styles.history} aria-label="Last attempt">
        <Text variant="body-emphasis-sm" as="h3">Last attempt</Text>
        <Text variant="body-sm" tone="secondary" as="div">
          <time dateTime={new Date(state.lastAt).toISOString()}>{managedDate(state.lastAt, state.timeZone)}</time>
          {' · '}{LEGACY_OUTCOME[state.lastAttempt]}
        </Text>
      </section>
    )
  }
  return (
    <section className={styles.history} aria-label="Recent runs">
      <Text variant="body-emphasis-sm" as="h3">Recent runs</Text>
      <ul className={styles.list}>
        {state.history.map((attempt) => {
          const { id, at, trigger, outcome, runId } = attempt
          const date = managedDate(at, state.timeZone)
          const source = trigger === 'scheduled' ? 'Scheduled' : 'Manual'
          return (
            <li key={id} className={styles.row}>
              <div>
                <Text variant="body-sm" tone="primary" as="div">{source} · {OUTCOME[outcome]}</Text>
                <Text variant="body-sm" tone="secondary" as="div">
                  <time dateTime={new Date(at).toISOString()}>{date}</time>
                </Text>
              </div>
              {runId && openRun && <Button hierarchy="ghost" endIcon={<ArrowUpRight />}
                aria-label={`Open session for ${source.toLowerCase()} run on ${date}`}
                onClick={() => openRun(runId)}>Open session</Button>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
