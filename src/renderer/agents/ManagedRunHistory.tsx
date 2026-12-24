import type { ReactNode } from 'react'
import { Button, Text } from '@orbit/design-system'
import { ArrowUpRight, CalendarClock, Play } from 'lucide-react'
import type { ManagedOutcome, ManagedState } from '../../shared/managedRuns'
import { managedDate } from './ManagedScheduleFields'
import styles from './ManagedRunHistory.module.css'

export const OUTCOME: Record<ManagedOutcome, string> = {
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

export function ManagedRunHistory({ state, openRun, review, showFailure, failureId }: {
  showFailure?: (id: string) => void
  failureId?: string
  state: Pick<ManagedState, 'history' | 'timeZone' | 'lastAt' | 'lastAttempt'>
  review?: (id: string, date: string) => ReactNode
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
  const compact = review && new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: state.timeZone,
  })
  return (
    <section className={styles.history} data-compact={!!review} aria-label="Recent runs">
      <Text variant="body-emphasis-sm" as="h3">Recent runs</Text>
      <ul className={styles.list}>
        {state.history.map((attempt) => {
          const { id, at, trigger, outcome, runId } = attempt
          const date = managedDate(at, state.timeZone)
          const source = trigger === 'scheduled' ? 'Scheduled' : 'Manual'
          return (
            <li key={id} className={styles.row}>
              {review ? <span className={styles.date} title={source + ' · ' + OUTCOME[outcome] + ' · ' + date}>
                {trigger === 'scheduled' ? <CalendarClock size={14} /> : <Play size={13} />}
                <time dateTime={new Date(at).toISOString()}>{compact?.format(at)}</time>
                {outcome === 'failed' && showFailure ? <button className={styles.failed}
                  aria-label={`Failed ${source.toLowerCase()} run on ${date}`} aria-pressed={id === failureId}
                  onClick={() => showFailure(id)}>Failed</button> : outcome !== 'completed' && <span>{OUTCOME[outcome]}</span>}
              </span> : <div>
                <Text variant="body-sm" tone="primary" as="div">{source} · {OUTCOME[outcome]}</Text>
                <Text variant="body-sm" tone="secondary" as="div">
                  <time dateTime={new Date(at).toISOString()}>{date}</time>
                </Text>
              </div>}
              {review?.(id, date)}
              {runId && openRun && <Button hierarchy="ghost" size={review ? 'xs' : 'sm'} iconOnly={!!review} startIcon={review && <ArrowUpRight />} endIcon={!review && <ArrowUpRight />}
                aria-label={`Open session for ${source.toLowerCase()} run on ${date}`}
                onClick={() => openRun(runId)}>{review ? null : 'Open session'}</Button>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
