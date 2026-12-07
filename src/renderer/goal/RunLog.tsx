import { Button, HStack, Text } from '@orbit/design-system'
import { Fragment, memo, useMemo } from 'react'
import { agentLabel, modelLabel } from '../../shared/models'
import { isObserved, OUTSIDE_PLACE } from '../../shared/outside'
import { describePending } from '../../shared/pendingPrompt'
import { CLOSED_WHILE_ACTIVE, isComparisonAction, isFinalAnswer, openDeliveryIndex, resumeCommand, runState, START_NEW_RUN } from '../../shared/runs'
import { formatTime, formatWhen, isActive } from '../../shared/status'
import type { DeliveryAction, RecoveryRecord, Run, RunEvent, RunOutside } from '../../shared/types'
import { useAction } from '../state/useAction'
import { PROVIDER_LABEL } from '../composer/send'
import { SentAttachments } from '../thread/SentAttachments'
import { ShellOutput } from '../thread/ShellBlock'
import { Markdown } from '../thread/Markdown'
import { useCopy } from '../state/useCopy'
import { useModels } from '../state/useModels'
import { shellsOf } from '../../shared/thread'
import type { ImageUrl } from '../thread/SentAttachments'
import type { CompareLoad } from './comparing'
import { GeneratedLine } from './Generated'
import styles from './GoalView.module.css'
import shared from './shared.module.css'

const time = (iso: string) => formatTime(new Date(iso))

/** Where a filed outside session was started, as a sentence names it. */
const placeOf = (outside: RunOutside): string => OUTSIDE_PLACE[outside.startedIn]

/**
 * A run's header label: provider and model; for a filed outside session, where it started; for a run Orbit started
 * that was continued elsewhere, where it runs now.
 */
const runLabel = (run: Run): string =>
  `${PROVIDER_LABEL[run.provider]} · ${
    run.outside && run.origin === 'external'
      ? `Started in ${placeOf(run.outside)}`
      : isObserved(run)
        ? `Continued in ${placeOf(run.outside)}`
        : agentLabel(run.model, run.fast, run.effort)
  }`

/** One stored event. Memoized: a refresh appends events without touching the ones already shown. */
const EventLine = memo(function EventLine({ e, imageUrl, folder }: { e: RunEvent['event']; imageUrl: ImageUrl; folder: string }) {
  switch (e.type) {
    case 'message':
      if (e.role === 'user') {
        // Shell commands Chad ran (`!cmd`) ride ahead of his words: each shows as he typed it, with its output.
        const { shells, text: said } = e.handoff ? { shells: [], text: e.handoff.instruction } : shellsOf('', e.text)
        return (
          <div className={styles.user}>
            <Text variant="body-xs" tone="tertiary">
              You
            </Text>
            {shells.map((sh) => (
              <Fragment key={sh.id}>
                {sh.command !== null && (
                  <Text variant="body-md" className={styles.prose}>
                    {`! ${sh.command}`}
                  </Text>
                )}
                <ShellOutput stdout={sh.stdout} stderr={sh.stderr} />
              </Fragment>
            ))}
            {e.images && e.images.length > 0 && <SentAttachments images={e.images} url={imageUrl} />}
            {said && (
              <Text variant="body-md" className={styles.prose}>
                {said}
              </Text>
            )}
            {e.handoff && <SentContext context={e.handoff.context} items={e.handoff.items} />}
          </div>
        )
      }
      if (e.recovered) {
        return (
          <div className={styles.user}>
            <Text variant="body-xs" tone="tertiary">
              Recovered after restart
            </Text>
            <Markdown text={e.text} folder={folder} />
          </div>
        )
      }
      return (
        <Markdown text={e.text} folder={folder} compact={!e.final} />
      )
    case 'tool.started':
      return (
        <Text variant="body-sm" tone="tertiary" className={styles.tool}>
          {e.name} {e.summary}
        </Text>
      )
    case 'request.opened':
      return <RequestLine kind={e.kind} prompt={e.prompt} />
    case 'run.failed':
    case 'speed.standard':
    case 'notice':
      return (
        <Text variant="body-sm" tone={e.type === 'run.failed' ? 'system-destructive' : 'secondary'} className={styles.prose}>
          {e.message}
        </Text>
      )
    default:
      return null
  }
})

/** The context a handoff sent after Chad's message, collapsed until opened; shown exactly as the agent received it. */
function SentContext({ context, items }: { context: string; items: number }) {
  return (
    <details className={styles.context}>
      <Text variant="body-sm" tone="secondary" as="summary" className={styles.contextSummary}>
        Context from Orbit ({items} {items === 1 ? 'item' : 'items'})
      </Text>
      <Text variant="body-sm" tone="secondary" className={styles.contextText}>
        {context}
      </Text>
    </details>
  )
}

function RequestLine({ kind, prompt }: { kind: 'approval' | 'question'; prompt: unknown }) {
  const view = useMemo(() => describePending({ kind, prompt }), [kind, prompt])
  return (
    <Text variant="body-sm" tone="tertiary">
      {view.kind === 'approval' ? `Asked to approve: ${view.title}` : 'Asked a question'}
    </Text>
  )
}

/** Links a handed-off run to its source run: a click scrolls the log to that run and focuses it. */
function HandedOffFrom({ source }: { source: Run }) {
  return (
    <Text variant="body-sm" tone="secondary">
      <a
        href={`#run-${source.id}`}
        className={shared.link}
        onClick={(e) => {
          e.preventDefault()
          const target = document.getElementById(`run-${source.id}`)
          target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
          target?.focus({ preventScroll: true })
        }}
      >
        Handed off from {PROVIDER_LABEL[source.provider]} run
      </a>
    </Text>
  )
}

export interface RunLogProps {
  runs: Run[]
  events: RunEvent[]
  now?: number
  /** Offered on a run with a final answer: a second opinion on that answer, without showing it to the other agent. */
  onSecondOpinion?(run: Run): void
  /** Offered on a run with a final answer: a review of that exact answer. */
  onReview?(run: Run): void
  /** The comparison preview loading or failed, keyed `opinion:<runId>` or `review:<runId>`. */
  compareLoad?: CompareLoad | null
  /** Chad's choice on a run's open uncertain delivery; resolves or rejects to the run log, which shows the error. */
  onResolveDelivery?(runId: string, action: DeliveryAction): Promise<unknown>
  /** Where an image Chad sent loads from, to show it under his message. */
  imageUrl: ImageUrl
}

interface RunLines {
  lines: RunEvent[]
  openDelivery: RunEvent | undefined
  /** The run's latest note on its provider record after a restart; null when it has none (the record was found). */
  record: RecoveryRecord | null
}

const NO_LINES: RunLines = { lines: [], openDelivery: undefined, record: null }

/**
 * Every run of the goal, oldest first, each labeled with its provider and model, then its messages and tools. A
 * main-line run with a final answer, not working again, offers a second opinion and a review of it. The labels follow
 * the catalog (useModels): a model discovered later shows its name, not its id.
 */
export function RunLog({ runs, events, now = Date.now(), onSecondOpinion, onReview, compareLoad, onResolveDelivery, imageUrl }: RunLogProps) {
  useModels()
  // Each run's events, and its open uncertain delivery: only the latest with no resolution after it offers actions.
  const byRun = useMemo(() => {
    const out = new Map<string, RunLines>()
    for (const e of events) {
      let entry = out.get(e.runId)
      if (!entry) out.set(e.runId, (entry = { lines: [], openDelivery: undefined, record: null }))
      entry.lines.push(e)
      if (e.event.type === 'recovery.record') entry.record = e.event.record
    }
    for (const entry of out.values()) entry.openDelivery = entry.lines[openDeliveryIndex(entry.lines.map((l) => l.event))]
    return out
  }, [events])
  if (runs.length === 0) {
    return (
      <Text variant="body-sm" tone="tertiary">
        No work yet. Write below to start a run.
      </Text>
    )
  }
  return (
    <ol className={styles.log} aria-label="Work log">
      {runs.map((run) => {
        const state = runState(run, now)
        const { lines, openDelivery, record } = byRun.get(run.id) ?? NO_LINES
        const label = runLabel(run)
        const source = run.handedOffFrom ? runs.find((r) => r.id === run.handedOffFrom) : undefined
        return (
          <li key={run.id} id={`run-${run.id}`} tabIndex={-1} className={styles.run}>
            <div role="group" aria-label={`Run ${label}`} className={styles.runHeader}>
              <div className={styles.runHead}>
                <Text variant="body-emphasis-sm" as="h3">
                  {label}
                </Text>
                <Text variant="body-xs" tone={state.tone}>
                  {state.text}
                </Text>
                <Text variant="body-xs" tone="tertiary">
                  {time(run.startedAt)}
                </Text>
              </div>
              {run.sessionTitle ? (
                // The session's own name (Chad's rename, or its app's title) comes first, shown as written.
                <Text variant="body-emphasis-md" className={shared.verbatim}>
                  {run.sessionTitle}
                </Text>
              ) : run.generatedTitle ? (
                <GeneratedLine text={run.generatedTitle} variant="body-emphasis-md" tone="primary" />
              ) : (
                // Without housekeeping the run keeps its plain title: the instruction's first 40 characters.
                <Text variant="body-emphasis-md" className={shared.verbatim}>
                  {run.title}
                </Text>
              )}
              {run.updateLine && <GeneratedLine text={run.updateLine} />}
              {source && <HandedOffFrom source={source} />}
              {run.origin === 'external' && run.outside?.sessionStartedAt && (
                <Text variant="body-sm" tone="tertiary">
                  {`Session started ${formatWhen(run.outside.sessionStartedAt, now)}`}
                </Text>
              )}
              {(run.origin === 'external' || isObserved(run)) && <OutsideNote run={run} lines={lines} />}
            </div>
            {lines.map((l) =>
              l === openDelivery ? (
                <DeliveryUncertain
                  key={`${l.runId}-${l.seq}`}
                  runId={run.id}
                  text={l.event.type === 'delivery.uncertain' ? l.event.text : ''}
                  canResend={!(l.event.type === 'delivery.uncertain' && l.event.resend === 'none')}
                  onResolve={onResolveDelivery}
                />
              ) : (
                <EventLine key={`${l.runId}-${l.seq}`} e={l.event} imageUrl={imageUrl} folder={run.folder} />
              ),
            )}
            {run.status === 'interrupted' && run.error && <Interrupted run={run} record={record} />}
            {run.status === 'failed' && run.error && !lines.some((l) => l.event.type === 'run.failed') && (
              <Text variant="body-sm" tone="system-destructive" className={styles.prose}>
                {run.error}
              </Text>
            )}
            {(onSecondOpinion || onReview) &&
              !isObserved(run) &&
              !isComparisonAction(run.stepAction) &&
              !isActive(run.status) &&
              lines.some((l) => isFinalAnswer(l.event)) && (
                <CompareActions run={run} load={compareLoad} onSecondOpinion={onSecondOpinion} onReview={onReview} />
              )}
          </li>
        )
      })}
    </ol>
  )
}

/**
 * A run Orbit could not settle: why it stopped, and how to pick it up again. Resuming is offered only for a session
 * that exists: one Orbit knows the id of and whose record was not missing after a restart; the terminal command
 * only for a session Orbit started.
 */
function Interrupted({ run, record }: { run: Run; record: RecoveryRecord | null }) {
  const resumable = run.nativeRef !== null && record !== 'missing'
  const command = resumable && run.nativeRef && run.origin === 'orbit' ? resumeCommand(run, run.nativeRef) : null
  return (
    <div className={styles.user}>
      <Text variant="body-sm" tone="system-destructive" className={styles.prose}>
        {run.error === CLOSED_WHILE_ACTIVE ? 'Interrupted when Orbit closed' : run.error}
      </Text>
      {record === 'unreadable' && (
        <Text variant="body-sm" tone="secondary">
          Orbit could not read this session's record
        </Text>
      )}
      {resumable && (
        <Text variant="body-sm" tone="secondary">
          Continue below to resume this session
        </Text>
      )}
      {command && <ResumeCommand command={command} />}
    </div>
  )
}

/**
 * Under an outside session's header. While Orbit only observes it: where its approvals are answered (never in
 * Orbit) and the command that resumes it in a terminal. Once Chad continued it here: the model Orbit continues on.
 */
function OutsideNote({ run, lines }: { run: Run; lines: RunEvent[] }) {
  useModels()
  if (isObserved(run)) {
    const command = run.nativeRef ? resumeCommand(run, run.nativeRef) : null
    return (
      <>
        <Text variant="body-sm" tone="tertiary">
          {`Approvals for this session are in ${placeOf(run.outside)}`}
        </Text>
        {command && <ResumeCommand command={command} lead="Resume it in a terminal:" />}
      </>
    )
  }
  const driven = lines.findLast((l) => l.event.type === 'external.driven')?.event
  if (driven?.type !== 'external.driven') return null
  return (
    <Text variant="body-sm" tone="tertiary">
      {driven.defaultModel
        ? `Continued in Orbit on ${modelLabel(driven.model)}, the default model (the outside model is not recorded)`
        : `Continued in Orbit on ${modelLabel(driven.model)}`}
    </Text>
  )
}

/** The command that resumes a session in a terminal, with a button that copies it. */
export function ResumeCommand({ command, lead = 'Or in a terminal:' }: { command: string; lead?: string }) {
  const { copied, copy } = useCopy(command)
  return (
    <HStack gap="gap-sm" align="center" wrap>
      <Text variant="body-sm" tone="tertiary">
        {lead}
      </Text>
      <Text variant="body-sm" as="code" className={styles.command}>
        {command}
      </Text>
      <Button hierarchy="ghost" size="xs" aria-label={`Copy ${command}`} onClick={copy}>
        {copied === 'yes' ? 'Copied' : 'Copy'}
      </Button>
      {copied === 'failed' && (
        <Text variant="body-xs" tone="system-destructive" role="alert">
          Could not copy
        </Text>
      )}
    </HStack>
  )
}

/**
 * Shown right after the stored message Orbit could not confirm the agent received. Nothing is ever sent again on its
 * own: "Send again" sends it once (both buttons lock until main answers), "Dismiss" only records the choice. A
 * message no session can take (`canResend` false) offers only Dismiss, and says how to send it.
 */
function DeliveryUncertain({
  runId,
  text,
  canResend,
  onResolve,
}: {
  runId: string
  text: string
  canResend: boolean
  onResolve?: RunLogProps['onResolveDelivery']
}) {
  const { run, busy, error } = useAction()
  return (
    <div className={styles.user}>
      <Text variant="body-sm" tone="secondary">
        Orbit cannot confirm this was delivered
      </Text>
      <Text variant="body-sm" tone="tertiary" className={styles.quoteLine} title={text}>
        {`\u201c${text}\u201d`}
      </Text>
      {!canResend && (
        <Text variant="body-sm" tone="secondary">
          {START_NEW_RUN}
        </Text>
      )}
      {onResolve && (
        <HStack gap="gap-sm">
          {canResend && (
            <Button hierarchy="ghost" size="xs" disabled={busy} onClick={() => void run(() => onResolve(runId, 'resend'))}>
              Send again
            </Button>
          )}
          <Button hierarchy="ghost" size="xs" disabled={busy} onClick={() => void run(() => onResolve(runId, 'dismiss'))}>
            Dismiss
          </Button>
        </HStack>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}

/** Second opinion and Review under a run: both wait while either preview loads; a failed load shows here. */
function CompareActions({
  run,
  load,
  onSecondOpinion,
  onReview,
}: {
  run: Run
  load: CompareLoad | null | undefined
  onSecondOpinion?(run: Run): void
  onReview?(run: Run): void
}) {
  const mine = load && (load.key === `opinion:${run.id}` || load.key === `review:${run.id}`) ? load : null
  const waiting = Boolean(load?.busy)
  return (
    <div className={styles.user}>
      <HStack gap="gap-sm">
        {onSecondOpinion && (
          <Button
            hierarchy="ghost"
            size="xs"
            disabled={waiting}
            aria-busy={mine?.busy && mine.key.startsWith('opinion:') ? true : undefined}
            onClick={() => onSecondOpinion(run)}
          >
            Second opinion
          </Button>
        )}
        {onReview && (
          <Button
            hierarchy="ghost"
            size="xs"
            disabled={waiting}
            aria-busy={mine?.busy && mine.key.startsWith('review:') ? true : undefined}
            onClick={() => onReview(run)}
          >
            Review
          </Button>
        )}
      </HStack>
      {mine?.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {mine.error}
        </Text>
      )}
    </div>
  )
}
