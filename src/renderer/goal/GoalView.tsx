import { Text } from '@orbit/design-system'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Attachment } from '../../shared/attachments'
import { errorMessage } from '../../shared/errors'
import { defaultCompareChoice } from '../../shared/models'
import { isObserved } from '../../shared/outside'
import { isComparisonAction } from '../../shared/runs'
import { isActive } from '../../shared/status'
import type {
  AgentChoice, AnswerResult, ArtifactVersion, CompareKind, CompareRequest, CompareTarget, Comparison, Decision, Goal, HandoffPacket, OpinionPacket,
  PendingRequest, RequestAnswer, ReviewPacket, Run, RunEvent,
} from '../../shared/types'
import { ComparePreview } from '../compare/ComparePreview'
import { Composer } from '../composer/Composer'
import type { SendAction } from '../composer/send'
import { runSpeed } from '../composer/SpeedPicker'
import type { CompareLoad } from './comparing'
import { Comparisons } from './Comparisons'
import type { ComparisonsProps } from './Comparisons'
import { Decisions } from './Decisions'
import type { DecisionsProps } from './Decisions'
import { Files } from './Files'
import { DoneCheck, StatusLabel } from '../board/status'
import { GoalGlyph } from './look'
import { PendingCard } from './PendingCard'
import { RunLog } from './RunLog'
import type { RunLogProps } from './RunLog'
import { useAttended } from '../state/attended'
import { useAgents } from '../state/useAgents'
import { useFocusFlash } from '../state/useFocusFlash'
import { useCovered } from '../state/covered'
import type { SearchFocus } from '../state/useOrbit'
import styles from './GoalView.module.css'
import { useAction } from '../state/useAction'

export interface GoalViewProps {
  goal: Goal
  runs: Run[]
  events: RunEvent[]
  pending: PendingRequest[]
  decisions: Decision[]
  files: ArtifactVersion[]
  /** The goal's comparisons, oldest first. */
  comparisons: Comparison[]
  onRecordDecision: DecisionsProps['onRecord']
  onConfirmDecision: DecisionsProps['onConfirm']
  onDismissDecision: DecisionsProps['onDismiss']
  onOpenExternal: DecisionsProps['onOpenExternal']
  onAnswer(pendingId: string, answer: RequestAnswer): Promise<AnswerResult>
  onSend(action: SendAction, text: string, images: Attachment[]): Promise<void>
  /** The handoff packet from one of this goal's runs, for the preview. */
  onPreviewHandoff(fromRunId: string): Promise<HandoffPacket>
  /** What a second opinion on runId's answer would carry; never the answer itself. */
  onPreviewOpinion(runId: string): Promise<OpinionPacket>
  /** What a review of the target would carry. */
  onPreviewReview(target: CompareTarget): Promise<ReviewPacket>
  /** Starts a second opinion or review; a rejection stays in the preview. */
  onStartComparison(req: CompareRequest): Promise<void>
  onAdopt: ComparisonsProps['onAdopt']
  onSnapshotText: ComparisonsProps['onSnapshotText']
  onRevealSnapshot: ComparisonsProps['onRevealSnapshot']
  onStop(runId: string): void
  /** Turns fast mode on or off for a run mid-session (an Orbit run on a model with fast mode). */
  onSetFast(runId: string, fast: boolean): Promise<void>
  onResolveDelivery?: RunLogProps['onResolveDelivery']
  /** Where an image Chad sent loads from, for the run log. */
  imageUrl: RunLogProps['imageUrl']
  /** Called once per unseen final output while this goal is on screen. */
  onMarkSeen(runId: string): void
  /** Marks the goal done, or reopens it; a returned promise holds the check until it settles. */
  onMarkDone(id: string): unknown
  onReopen(id: string): unknown
  /** A search hit to scroll to and briefly highlight; passed once the goal's rows are loaded. */
  focus?: Omit<SearchFocus, 'goalId'> | null
  /** The focus was handled (shown, or not on the page), so it is not shown again. */
  onFocused?(): void
}

/** The row a search hit points at, found by the anchor each section puts on its rows. */
function hitSelector(focus: NonNullable<GoalViewProps['focus']>): string {
  const id = CSS.escape(focus.refId)
  if (focus.kind === 'decision') return `[data-decision-id="${id}"]`
  if (focus.kind === 'file') return `[data-artifact-id="${id}"]`
  return `#${CSS.escape(`run-${focus.refId}`)}`
}

/** An open comparison preview: what it shows and the agent it starts on. */
interface OpenCompare {
  kind: CompareKind
  packet: OpinionPacket | ReviewPacket
  choice: AgentChoice
}

/**
 * One goal: what it is and what it needs from you at the top, then its decisions and files, the work log below,
 * the composer at the bottom.
 */
export function GoalView({
  goal,
  runs,
  events,
  pending,
  decisions,
  files,
  comparisons,
  onRecordDecision,
  onConfirmDecision,
  onDismissDecision,
  onOpenExternal,
  onAnswer,
  onSend,
  onPreviewHandoff,
  onPreviewOpinion,
  onPreviewReview,
  onStartComparison,
  onAdopt,
  onSnapshotText,
  onRevealSnapshot,
  onStop,
  onSetFast,
  onResolveDelivery,
  imageUrl,
  onMarkSeen,
  onMarkDone,
  onReopen,
  focus,
  onFocused,
}: GoalViewProps) {
  // The composer works on the main line: second opinions and reviews run beside it, never as its last run or a
  // reason to wait. Adopted findings are main line.
  const mainLine = useMemo(() => runs.filter((r) => !isComparisonAction(r.stepAction)), [runs])
  const lastRun = mainLine.length > 0 ? mainLine[mainLine.length - 1]! : null
  // Stable per run (as the thread view's), so the composer's speed picker keeps its memoized props across run events.
  const lastRunId = lastRun?.id ?? null
  const setFastRef = useRef(onSetFast)
  setFastRef.current = onSetFast
  const setLastRunFast = useCallback((fast: boolean) => (lastRunId ? setFastRef.current(lastRunId, fast) : Promise.resolve()), [lastRunId])
  // An outside session Orbit only observes is not a run Orbit is working on (main expires any request on one).
  const observedIds = useMemo(() => new Set(runs.filter(isObserved).map((r) => r.id)), [runs])
  const open = pending.filter((p) => p.state === 'open')
  const busy = mainLine.some((r) => isActive(r.status) && !observedIds.has(r.id))

  // A comparison opens with its preview, one load at a time. The buttons that asked wait while it loads, and a
  // failed load shows beside that run or file until the next attempt.
  const [compare, setCompare] = useState<OpenCompare | null>(null)
  const [load, setLoad] = useState<CompareLoad | null>(null)
  const loading = useRef(false)
  const { detected } = useAgents()
  const openCompare = async (key: string, kind: CompareKind, sourceRunId: string, fetch: () => Promise<OpinionPacket | ReviewPacket>) => {
    if (loading.current) return
    loading.current = true
    setLoad({ key, busy: true, error: null })
    try {
      // The default agent is an installed provider other than the run being compared.
      const source = runs.find((r) => r.id === sourceRunId)
      if (!source) throw new Error('The run behind this is not loaded yet; try again in a moment')
      setCompare({ kind, packet: await fetch(), choice: defaultCompareChoice(source.provider, detected) })
      setLoad(null)
    } catch (err) {
      setLoad({ key, busy: false, error: errorMessage(err) })
    } finally {
      loading.current = false
    }
  }
  const startComparison = async (req: CompareRequest) => {
    await onStartComparison(req)
    setCompare(null)
  }

  // Showing a run's final output is seeing it: the goal leaves Ready to review. It counts only while Orbit is
  // visible and focused, so output that lands behind another app stays Ready to review until Chad looks. Each
  // unseen output is reported once; a later turn's output (unseen again) is reported again.
  // Not while Settings covers the goal either; uncovering it re-checks.
  const focused = useAttended()
  const covered = useCovered()
  const attended = focused && !covered
  const reported = useRef(new Set<string>())
  useEffect(() => {
    for (const r of runs) {
      if (r.hasOutput && !r.outputSeenAt) {
        // Only the report waits for attention; an acknowledged run is forgotten either way, so its next output counts.
        if (attended && !reported.current.has(r.id)) {
          reported.current.add(r.id)
          onMarkSeen(r.id)
        }
      } else {
        reported.current.delete(r.id)
      }
    }
  }, [runs, onMarkSeen, attended])
  const done = goal.status === 'done'
  // One click at a time: the check changes only once the goals broadcast lands, so a second click would repeat it.
  const toggleDone = useAction()
  const scrollRef = useRef<HTMLDivElement>(null)
  useFocusFlash(scrollRef, hitSelector, focus, onFocused)

  return (
    <div className={styles.view}>
      <div ref={scrollRef} className={styles.scroll}>
        <div className={styles.measure}>
          <header className={styles.header}>
            <div className={styles.titleRow}>
              <GoalGlyph icon={goal.icon} color={goal.color} size={22} />
              <Text variant="heading-h2" as="h1" className={styles.title}>
                {goal.title}
              </Text>
              <DoneCheck
                done={done}
                accent
                disabled={toggleDone.busy}
                onToggle={() => void toggleDone.run(async () => (done ? onReopen(goal.id) : onMarkDone(goal.id)))}
              />
            </div>
            <Text variant="body-sm" tone="secondary">
              <StatusLabel status={goal.status} background={goal.background} jobs={goal.jobs} />
              {goal.summary ? ` · ${goal.summary}` : ''}
            </Text>
          </header>

          {open.length > 0 && (
            <section aria-label="Needs you" className={styles.pending}>
              {open.map((p) => (
                <PendingCard key={p.id} pending={p} onAnswer={(a) => onAnswer(p.id, a)} />
              ))}
            </section>
          )}

          <Decisions
            decisions={decisions}
            onRecord={onRecordDecision}
            onConfirm={onConfirmDecision}
            onDismiss={onDismissDecision}
            onOpenExternal={onOpenExternal}
          />

          <Files
            files={files}
            runs={runs}
            compareLoad={load}
            onReview={(v) =>
              void openCompare(`file:${v.id}`, 'review', v.runId, () => onPreviewReview({ kind: 'file', versionId: v.id }))
            }
          />

          <Comparisons
            comparisons={comparisons}
            runs={runs}
            events={events}
            files={files}
            pending={open}
            onAdopt={onAdopt}
            onSnapshotText={onSnapshotText}
            onRevealSnapshot={onRevealSnapshot}
          />

          <RunLog
            runs={runs}
            events={events}
            compareLoad={load}
            onResolveDelivery={onResolveDelivery}
            imageUrl={imageUrl}
            onSecondOpinion={(r) => void openCompare(`opinion:${r.id}`, 'second_opinion', r.id, () => onPreviewOpinion(r.id))}
            onReview={(r) => void openCompare(`review:${r.id}`, 'review', r.id, () => onPreviewReview({ kind: 'answer', runId: r.id }))}
          />
          {compare && (
            <ComparePreview
              kind={compare.kind}
              packet={compare.packet}
              defaultChoice={compare.choice}
              onCancel={() => setCompare(null)}
              onSend={startComparison}
            />
          )}
        </div>
      </div>
      <div className={styles.composerBar}>
        <div className={styles.measure}>
          <Composer
            key={`${goal.id}:${lastRun?.id ?? ''}`}
            lastRun={lastRun}
            busy={busy}
            onSend={onSend}
            onPreviewHandoff={onPreviewHandoff}
            onStop={lastRun && !observedIds.has(lastRun.id) ? () => onStop(lastRun.id) : undefined}
            speed={runSpeed(lastRun, setLastRunFast)}
          />
        </div>
      </div>
    </div>
  )
}
