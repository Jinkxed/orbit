import { Button, InputControlItem, Tag, Text } from '@orbit/design-system'
import { useEffect, useMemo, useRef, useState } from 'react'
import { parseFindings } from '../../shared/compareText'
import { errorMessage } from '../../shared/errors'
import { agentLabel } from '../../shared/models'
import { COMPARE_KIND_LABEL, runDisplayTitle, runState } from '../../shared/runs'
import { formatTime, runNeedsYou } from '../../shared/status'
import type { ArtifactVersion, Comparison, PendingRequest, Run, RunEvent } from '../../shared/types'
import { Hash, toggle } from '../composer/HandoffPreview'
import { PROVIDER_LABEL } from '../composer/send'
import { useAction } from '../state/useAction'
import { useModels } from '../state/useModels'
import { InlineMarkdown, Markdown } from '../thread/Markdown'
import { FileIcon } from '../theme/icons'
import { finalAnswers } from './comparing'
import { relativeTo } from './Files'
import { GoalSection } from './GoalSection'
import styles from './Comparisons.module.css'
import shared from './shared.module.css'

export interface ComparisonsProps {
  comparisons: Comparison[]
  runs: Run[]
  events: RunEvent[]
  /** The goal's current file versions, to tell when a reviewed file changed since. */
  files: ArtifactVersion[]
  /** The goal's pending requests: a comparison waits for Chad only while one of its own is open. */
  pending?: PendingRequest[]
  now?: number
  /** Starts one adopt step with the selected findings; requestId is new per submit. */
  onAdopt(reviewRunId: string, findingIds: string[], requestId: string): Promise<void>
  /** A file review's stored snapshot as text (null for binary), first 200 KB. */
  onSnapshotText(comparisonId: string): Promise<{ text: string | null; truncated: boolean }>
  onRevealSnapshot(comparisonId: string): void
}

const runLabel = (run: Run | undefined): string =>
  run ? `${PROVIDER_LABEL[run.provider]} · ${agentLabel(run.model, run.fast, run.effort)}` : 'Unknown run'
const runTitle = (run: Run | undefined): string => (run ? runDisplayTitle(run) : 'a run')

/**
 * A comparison run's status line. A comparison is one turn that ends idle with its answer, so idle reads Finished
 * unless it has an open pending request or its turn ended on a question written as text; interrupted reads
 * Interrupted. Starting and working read as in the run log.
 */
export function comparisonState(run: Run, now: number, waiting: boolean): ReturnType<typeof runState> {
  if (runNeedsYou(run, waiting)) return { text: 'Waiting for you', tone: 'tertiary' }
  switch (run.status) {
    case 'idle':
    case 'completed':
      return { text: 'Finished', tone: 'tertiary' }
    case 'interrupted':
      return { text: 'Interrupted', tone: 'tertiary' }
    default:
      return runState(run, now)
  }
}

/**
 * The goal's second opinions and reviews, newest first. Each shows the original on the left and the comparison run on
 * the right (stacked on a narrow window). A review's findings can be adopted as a new main-line step.
 */
export function Comparisons({ comparisons, runs, events, files, pending = [], now = Date.now(), onAdopt, onSnapshotText, onRevealSnapshot }: ComparisonsProps) {
  // Its run labels follow the catalog: a model discovered later shows its name, not its id.
  useModels()
  const shown = useMemo(() => comparisons.filter((c) => c.kind !== 'adopt').reverse(), [comparisons])
  const answers = useMemo(() => finalAnswers(events), [events])
  // Each review's adopt steps, by the review run they adopt from.
  const adoptsBy = useMemo(() => {
    const out = new Map<string, Comparison[]>()
    for (const a of comparisons) {
      if (a.kind !== 'adopt' || !a.sourceRunId) continue
      out.set(a.sourceRunId, [...(out.get(a.sourceRunId) ?? []), a])
    }
    return out
  }, [comparisons])
  if (shown.length === 0) return null
  const byId = new Map(runs.map((r) => [r.id, r]))
  const waiting = new Set(pending.filter((p) => p.state === 'open').map((p) => p.runId))
  return (
    <GoalSection id="comparisons-heading" title="Comparisons">
      <ul aria-label="Comparisons" className={styles.list}>
        {shown.map((c) => (
          <li key={c.id}>
            <ComparisonBlock
              c={c}
              source={c.sourceRunId ? byId.get(c.sourceRunId) : undefined}
              run={byId.get(c.runId)}
              waiting={waiting.has(c.runId)}
              adopted={(adoptsBy.get(c.runId) ?? []).map((a) => byId.get(a.runId)).filter((r): r is Run => Boolean(r))}
              answers={answers}
              files={files}
              now={now}
              onAdopt={onAdopt}
              onSnapshotText={onSnapshotText}
              onRevealSnapshot={onRevealSnapshot}
            />
          </li>
        ))}
      </ul>
    </GoalSection>
  )
}

interface BlockProps extends Pick<ComparisonsProps, 'files' | 'onAdopt' | 'onSnapshotText' | 'onRevealSnapshot'> {
  /** Each run's final answer, by run id. */
  answers: Map<string, string>
  c: Comparison
  source: Run | undefined
  run: Run | undefined
  waiting: boolean
  adopted: Run[]
  now: number
}

function ComparisonBlock({ c, source, run, waiting, adopted, answers, files, now, onAdopt, onSnapshotText, onRevealSnapshot }: BlockProps) {
  const kind = COMPARE_KIND_LABEL[c.kind as keyof typeof COMPARE_KIND_LABEL]
  const file = c.target.kind === 'file'
  const subject = file ? (c.targetPath?.split('/').pop() ?? 'a file') : runTitle(source)
  const title = c.kind === 'review' ? `Review of ${subject}` : `Second opinion on ${subject}`
  const answer = run ? (answers.get(run.id) ?? null) : null
  const state = run ? comparisonState(run, now, waiting) : null
  return (
    <article aria-label={title} className={styles.block}>
      <Text variant="body-emphasis-md" className={shared.verbatim}>
        {title}
      </Text>
      <div className={styles.columns}>
        <div role="group" aria-label="Original" className={styles.column}>
          <ColumnHead label={runLabel(source)} detail={source ? formatTime(new Date(source.startedAt)) : null} />
          {file ? (
            <Snapshot c={c} folder={source?.folder} files={files} onSnapshotText={onSnapshotText} onRevealSnapshot={onRevealSnapshot} />
          ) : (
            <OriginalAnswer text={c.answerText ?? (source ? answers.get(source.id) : null) ?? null} folder={source?.folder ?? null} />
          )}
        </div>
        <div role="group" aria-label={kind} className={styles.column}>
          <ColumnHead label={runLabel(run)} detail={state?.text ?? null} tone={state?.tone} />
          {run?.status === 'failed' && run.error && !answer && (
            <Text variant="body-sm" tone="system-destructive" className={styles.prose}>
              {run.error}
            </Text>
          )}
          {answer !== null &&
            (c.kind === 'review' && run ? (
              <Findings reviewRunId={run.id} folder={run.folder} answer={answer} adopted={adopted} onAdopt={onAdopt} />
            ) : (
              <Markdown text={answer} folder={run?.folder ?? null} />
            ))}
        </div>
      </div>
    </article>
  )
}

function ColumnHead({ label, detail, tone = 'tertiary' }: { label: string; detail: string | null; tone?: 'tertiary' | 'system-destructive' }) {
  return (
    <div className={styles.head}>
      <Text variant="body-emphasis-sm">{label}</Text>
      {detail && (
        <Text variant="body-xs" tone={tone}>
          {detail}
        </Text>
      )}
    </div>
  )
}

/** The reviewed file as it was: path, short hash and the snapshot's text, which later edits never change. */
function Snapshot({
  c,
  folder,
  files,
  onSnapshotText,
  onRevealSnapshot,
}: Pick<BlockProps, 'c' | 'files' | 'onSnapshotText' | 'onRevealSnapshot'> & { folder: string | undefined }) {
  const [snap, setSnap] = useState<{ text: string | null; truncated: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // A snapshot never changes, so it is read once per comparison, however often the reader function is recreated.
  const read = useRef(onSnapshotText)
  read.current = onSnapshotText
  useEffect(() => {
    let live = true
    read.current(c.id).then(
      (s) => live && setSnap(s),
      (err: unknown) => live && setError(errorMessage(err)),
    )
    return () => {
      live = false
    }
  }, [c.id])
  const current = files.find((f) => f.path === c.targetPath)
  // Differs when a newer version was recorded, or when the file on disk no longer hashes to the current version.
  const changed = Boolean(current && c.targetSha256 && (current.sha256 !== c.targetSha256 || current.changedSince))
  return (
    <>
      <div className={styles.fileLine}>
        {c.targetPath && <FileIcon path={c.targetPath} size="xs" />}
        <Text variant="body-sm" className={shared.verbatim} title={c.targetPath ?? undefined}>
          {c.targetPath ? relativeTo(c.targetPath, folder) : 'Reviewed file'}
        </Text>
        <Hash sha256={c.targetSha256 ?? ''} />
        {changed && (
          <Tag color="warning">
            Changed since review
          </Tag>
        )}
        <Button hierarchy="ghost" size="xs" onClick={() => onRevealSnapshot(c.id)}>
          Open snapshot
        </Button>
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      {snap?.text != null && (
        <section aria-label="Reviewed snapshot" className={styles.snapshot} tabIndex={0}>
          <Text variant="body-sm" className={styles.prose}>
            {snap.text}
          </Text>
        </section>
      )}
      {snap?.truncated && (
        <Text variant="body-xs" tone="tertiary">
          Showing the first 200 KB
        </Text>
      )}
    </>
  )
}

/** A review's findings as checkboxes; the selected ones can be adopted as one new step. */
function Findings({
  reviewRunId,
  folder,
  answer,
  adopted,
  onAdopt,
}: {
  reviewRunId: string
  folder: string
  answer: string
  adopted: Run[]
  onAdopt: ComparisonsProps['onAdopt']
}) {
  const findings = useMemo(() => parseFindings(answer), [answer])
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const { run, busy, error } = useAction()
  const submit = () =>
    void run(async () => {
      // One request id per submit: a repeat of the same submit cannot start a second step.
      const ids = findings.map((f) => f.id).filter((id) => selected.has(id))
      await onAdopt(reviewRunId, ids, crypto.randomUUID())
      setSelected(new Set())
    })
  return (
    <>
      <div role="group" aria-label="Findings" className={shared.choices}>
        {findings.map((f) => (
          <InputControlItem
            key={f.id}
            variant="checkbox"
            className={shared.choice}
            label={
              <span className={`${shared.verbatim} ${styles.finding}`}>
                <InlineMarkdown text={f.text} folder={folder} />
              </span>
            }
            state={selected.has(f.id) ? 'selected' : 'enabled'}
            onToggle={() => setSelected((s) => toggle(s, f.id))}
          />
        ))}
      </div>
      <div className={styles.adoptRow}>
        <Button hierarchy="secondary" size="sm" disabled={selected.size === 0 || busy} onClick={submit}>
          Adopt selected
        </Button>
      </div>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
      {adopted.map((r) => (
        <div key={r.id} className={styles.adopted}>
          <Text variant="body-xs" tone="tertiary">
            Adopted as a new step
          </Text>
          <Text variant="body-sm" className={shared.verbatim}>
            {runTitle(r)}
          </Text>
        </div>
      ))}
      <details className={styles.full}>
        <Text variant="body-sm" tone="secondary" as="summary" className={styles.fullSummary}>
          Full review
        </Text>
        <Markdown text={answer} folder={folder} compact />
      </details>
    </>
  )
}

/** The original answer as the thread shows it, its Markdown formatted; a note when it was not stored. */
function OriginalAnswer({ text, folder }: { text: string | null; folder: string | null }) {
  if (text !== null) return <Markdown text={text} folder={folder} />
  return (
    <Text variant="body-md" className={styles.prose}>
      The original answer is not stored.
    </Text>
  )
}
