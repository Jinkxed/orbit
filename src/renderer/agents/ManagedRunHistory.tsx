import { useRef, useState, type MouseEvent, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Button, Text } from '@orbit/design-system'
import { ArrowUpRight, CalendarClock, ChevronRight, CircleMinus, CircleX, Play, X } from 'lucide-react'
import type { ManagedAttempt, ManagedOutcome, ManagedState } from '../../shared/managedRuns'
import type { DraftList, Revision } from '../../shared/portableAgents'
import { STATUS_LOOK } from '../board/look'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { FailureBody, type useInvestigation } from './FailureDetails'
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

type HistoryProps = {
  state: Pick<ManagedState, 'history' | 'timeZone' | 'lastAt' | 'lastAttempt'>
  openRun?: (id: string) => void
}

const compactRunDate = (timeZone: string) => new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone,
})

export function ManagedRunHistory({ state, openRun, review, showFailure, failureId }: HistoryProps & {
  showFailure?: (id: string) => void
  failureId?: string
  review?: (id: string, date: string) => ReactNode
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
  const compact = review && compactRunDate(state.timeZone)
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

const RUN_LOOK = {
  quiet: STATUS_LOOK.ready,
  filtered: { ...STATUS_LOOK.ready, Icon: CircleMinus },
  starting: STATUS_LOOK.working,
  handed_off: { ...STATUS_LOOK.working, Icon: ArrowUpRight },
  completed: { ...STATUS_LOOK.done, color: 'var(--status-recent)' },
  failed: { Icon: CircleX, color: 'var(--fg-system-destructive)' },
  interrupted: STATUS_LOOK.needs_you,
}

function InspectorRunList({ attempts, format, select, selected }: {
  attempts: ManagedAttempt[]
  format: (at: number) => string
  select: (id: string, event: MouseEvent<HTMLButtonElement>) => void
  selected?: string
}) {
  return <ul className={styles.list}>
    {attempts.map(({ id, outcome, at }) => {
      const { Icon, color } = RUN_LOOK[outcome]
      return <li key={id}>
        <button type="button" className={styles.inspectorRow} onClick={event => select(id, event)}
          aria-haspopup={selected === undefined ? 'dialog' : undefined}
          aria-pressed={selected === undefined ? undefined : id === selected}>
          <Icon size={14} color={color} aria-hidden />
          <span>{OUTCOME[outcome]}</span>
          <time dateTime={new Date(at).toISOString()}>{format(at)}</time>
          {selected === undefined && <ChevronRight size={13} aria-hidden />}
        </button>
      </li>
    })}
  </ul>
}

type InspectorProps = HistoryProps & {
  draft?: Revision
  investigation?: ReturnType<typeof useInvestigation>
  snapshot?: NonNullable<DraftList['portfolio']>[string]
}

export function InspectorHistory({ state, openRun, draft, investigation, snapshot }: InspectorProps) {
  const [selectedId, select] = useState<string | null>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const viewAll = useRef<HTMLButtonElement>(null)
  const { history, timeZone } = state
  const latest = history[0]
  if (!latest) return <ManagedRunHistory state={state} />

  const open = (id: string, event: MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget
    select(id)
  }
  const selected = history.find(attempt => attempt.id === selectedId)
  const { format } = compactRunDate(timeZone)

  return <Dialog.Root open={selectedId !== null} onOpenChange={next => { if (!next) select(null) }}>
    <section className={styles.history} aria-label="Recent runs">
      <div className={styles.historyHead}>
        <Text variant="body-emphasis-sm" as="h3">Recent runs</Text>
        <Button ref={viewAll} hierarchy="ghost" size="xs" aria-haspopup="dialog" onClick={event => open(latest.id, event)}>View all</Button>
      </div>
      <InspectorRunList attempts={history.slice(0, 3)} format={format} select={open} />
    </section>
    <DialogPortal>
      <Dialog.Overlay className={`${dialog.overlay} ${styles.activityOverlay}`} />
      <Dialog.Content className={`${dialog.content} ${styles.activity}`} aria-describedby={undefined}
        onCloseAutoFocus={event => {
          event.preventDefault()
          const target = opener.current?.isConnected ? opener.current : viewAll.current
          target?.focus()
        }}>
        <header className={styles.historyHead}>
          <Dialog.Title asChild><Text variant="heading-h3" as="h2">Run activity</Text></Dialog.Title>
          <Dialog.Close asChild>
            <Button hierarchy="ghost" size="xs" iconOnly startIcon={<X />} aria-label="Close run activity" />
          </Dialog.Close>
        </header>
        <div className={styles.activityBody}>
          <InspectorRunList attempts={history} format={format} select={select} selected={selectedId ?? undefined} />
          {selected ? <InspectorRunDetails attempt={selected} timeZone={timeZone} openRun={openRun}
            draft={draft} investigation={investigation} snapshot={snapshot} />
            : <Text role="status" variant="body-sm">This run is no longer in history. Select another run.</Text>}
        </div>
      </Dialog.Content>
    </DialogPortal>
  </Dialog.Root>
}

function InspectorRunDetails({ attempt, timeZone, openRun, draft, investigation, snapshot }: Omit<InspectorProps, 'state'> & {
  attempt: ManagedAttempt
  timeZone: string
}) {
  const { id, outcome, at, trigger, runId } = attempt
  const failed = outcome === 'failed'
  return <section className={styles.runDetails} aria-label={failed ? 'Failure details' : 'Run details'}>
    <Text variant="body-emphasis-sm" as="h3">{OUTCOME[outcome]}</Text>
    <Text variant="body-xs" as="div" tone="secondary">
      {trigger === 'scheduled' ? 'Scheduled' : 'Manual'} · <time dateTime={new Date(at).toISOString()}>{managedDate(at, timeZone)}</time>
    </Text>
    {failed && <FailureBody draft={draft} attempt={snapshot?.history.find(row => row.id === id) ?? attempt}
      folder={snapshot?.folder} investigation={investigation} />}
    {runId && openRun && <Dialog.Close asChild>
      <Button hierarchy="ghost" size="xs" endIcon={<ArrowUpRight />} onClick={() => openRun(runId)}>Open session</Button>
    </Dialog.Close>}
  </section>
}
