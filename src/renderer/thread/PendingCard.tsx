import { Button, Input, InputControlItem, RadioGroup, Stack, Text } from '@orbit/design-system'
import { useMemo, useState } from 'react'
import { describePending } from '../../shared/pendingPrompt'
import type { QuestionView } from '../../shared/pendingPrompt'
import type { AnswerResult, PendingRequest, RequestAnswer } from '../../shared/types'
import { ApprovalControls, ApprovalHeading } from './ApprovalControls'
import { StatusLabel } from '../board/status'
import { imagesInText } from '../../shared/localImages'
import { LocalImageRow } from './LocalImages'
import { useAnswerOnce } from '../state/useAnswerOnce'
import styles from './PendingCard.module.css'
import shared from '../shared.module.css'

export interface PendingCardProps {
  pending: PendingRequest
  /** Resolves with the IPC result. A rejection means the answer was not delivered and may be retried. */
  onAnswer(answer: RequestAnswer): Promise<AnswerResult>
  /** The folder the asking session runs in, where a relative image path in a question is; null when unknown. */
  folder: string | null
  /** This provider accepts a fresh decision for each request. */
  onceOnly?: boolean
}

/** An approval or question the CLI is waiting on. It answers once; every control locks after that. */
export function PendingCard({ pending, onAnswer, folder, onceOnly = false }: PendingCardProps) {
  // Answering locks the card; a failed send unlocks it again.
  const answer = useAnswerOnce((result: AnswerResult) => ({ settled: result.ok ? 'Sent' : result.reason === 'expired' ? 'Expired' : 'Already answered' }))
  const locked = answer.locked || pending.state !== 'open'
  const view = useMemo(() => {
    const details = describePending(pending)
    return onceOnly && details.kind === 'approval' ? { ...details, sessionScope: null, always: undefined } : details
  }, [pending, onceOnly])

  const compact = view.kind === 'approval' && view.reason && view.details.length === 1 &&
    !view.cwd && !view.sessionScope && !view.always && !view.acceptBlocked && !answer.status

  const send = (a: RequestAnswer) => {
    if (!locked) answer.send(() => onAnswer(a))
  }

  return (
    <Stack gap="gap-md" role="group" aria-label="Needs you" className={styles.box} data-pending-request={pending.id} data-compact={compact || undefined}>
      {view.kind === 'approval' ? <ApprovalHeading title={view.title} /> : <StatusLabel status="needs_you" />}
      {view.kind === 'approval' ? (
        <ApprovalBody view={view} locked={locked} send={send} />
      ) : (
        <QuestionBody questions={view.questions} locked={locked} send={send} folder={folder} />
      )}
      {answer.status && (
        <Text variant="body-sm" tone={answer.isError ? 'system-destructive' : 'secondary'} role="status">
          {answer.status}
        </Text>
      )}
    </Stack>
  )
}

function ApprovalBody({
  view,
  locked,
  send,
}: {
  view: Extract<ReturnType<typeof describePending>, { kind: 'approval' }>
  locked: boolean
  send: (a: RequestAnswer) => void
}) {
  const { always } = view
  return (
    <>
      {view.reason && <Text variant="body-md" className={styles.verbatim}>{view.reason}</Text>}
      {view.details.length > 0 && (
        <div className={styles.details}>
          {view.details.map((d, i) => (
            <div key={i} className={styles.row}>
              {d.label && <Text variant="body-sm" tone="secondary" className={styles.verbatim}>{d.label}</Text>}
              {d.code !== undefined && (
                <div>
                  {/* Focusable so a long value scrolls from the keyboard; unlabeled, so a screen reader reads the value itself. */}
                  <pre className={`${styles.verbatim} ${styles.value} ${styles.detail}`} tabIndex={0}>{d.code}</pre>
                  {d.note && <Text variant="body-sm" tone="secondary" role="note">{d.note}</Text>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {view.cwd && <Text variant="body-sm" tone="secondary" className={styles.verbatim}>{view.cwd}</Text>}
      <ApprovalControls
        locked={locked}
        decisions={view.decisions}
        acceptDisabled={!!view.acceptBlocked}
        declineDisabled={!!view.declineDisabled}
        accept={() => send({ kind: 'approval', decision: 'accept' })}
        decline={() => send({ kind: 'approval', decision: 'decline' })}
        session={view.sessionScope ? { scope: view.sessionScope, send: () => send({ kind: 'approval', decision: 'acceptForSession' }) } : undefined}
        always={always && { scope: always.scope, send: () => send({ kind: 'approval', decision: 'acceptAlways', generation: always.generation }) }}
      />
      {view.acceptBlocked && <Text variant="body-sm" tone="secondary">{view.acceptBlocked}</Text>}
    </>
  )
}

function QuestionBody({
  questions,
  locked,
  send,
  folder,
}: {
  questions: QuestionView[]
  locked: boolean
  send: (a: RequestAnswer) => void
  folder: string | null
}) {
  // Chosen labels per question key, in click order, and typed answers per question key.
  const [chosen, setChosen] = useState<Record<string, string[]>>({})
  const [typed, setTyped] = useState<Record<string, string>>({})
  const answerFor = (q: QuestionView): string => {
    const text = (typed[q.key] ?? '').trim()
    // Single select: a typed answer replaces the option (choosing an option clears the text). Multi select: both.
    const parts = q.multiSelect || !text ? [...(chosen[q.key] ?? []), ...(text ? [text] : [])] : [text]
    return parts.join(', ')
  }
  const answered = questions.filter((q) => answerFor(q) !== '').length
  const ready = questions.length > 0 && answered === questions.length
  const many = questions.length > 1

  const toggle = (q: QuestionView, label: string) => {
    if (!q.multiSelect) setTyped((prev) => ({ ...prev, [q.key]: '' }))
    setChosen((prev) => {
      const current = prev[q.key] ?? []
      if (!q.multiSelect) return { ...prev, [q.key]: [label] }
      return { ...prev, [q.key]: current.includes(label) ? current.filter((l) => l !== label) : [...current, label] }
    })
  }

  const type = (q: QuestionView, text: string) => {
    setTyped((prev) => ({ ...prev, [q.key]: text }))
    if (!q.multiSelect && text) setChosen((prev) => ({ ...prev, [q.key]: [] }))
  }

  const submit = () => {
    const answers: Record<string, string> = {}
    for (const q of questions) answers[q.key] = answerFor(q)
    send({ kind: 'question', answers })
  }

  return (
    <>
      <Stack gap="gap-none">
        {questions.map((q, i) => {
          const rows = q.options.map((o) => {
            const selected = (chosen[q.key] ?? []).includes(o.label)
            return (
              <InputControlItem
                key={o.label}
                variant={q.multiSelect ? 'checkbox' : 'radio'}
                className={shared.choice}
                // Named by the label alone; the description is read after it.
                aria-label={o.label}
                aria-description={o.description || undefined}
                label={
                  <Stack as="span" gap="gap-none" className={`${styles.verbatim} ${styles.optionText}`}>
                    {o.label}
                    {o.description && (
                      <Text as="span" variant="body-sm" tone={locked && !selected ? 'disabled' : 'secondary'}>
                        {o.description}
                      </Text>
                    )}
                  </Stack>
                }
                state={selected ? 'selected' : locked ? 'disabled' : 'enabled'}
                onToggle={() => !locked && toggle(q, o.label)}
              />
            )
          })
          const eyebrow = [many && `${i + 1} of ${questions.length}`, q.header, q.multiSelect && 'Choose any'].filter(Boolean).join(' · ')
          return (
            <Stack key={q.key} gap="gap-sm" className={styles.question}>
              <Stack gap="gap-xs">
                {eyebrow && (
                  <Text variant="body-xs" tone="tertiary" className={styles.verbatim}>
                    {eyebrow}
                  </Text>
                )}
                <Text variant="body-emphasis-md" className={styles.verbatim}>
                  {q.text}
                </Text>
              </Stack>
              {/* The images the question and its answers name, above the answers: a "pick one" shows its choices. */}
              <LocalImageRow images={imagesInText([q.text, ...q.options.flatMap((o) => [o.label, o.description])], folder)} />
              {rows.length > 0 &&
                (q.multiSelect ? (
                  <div className={shared.choices}>{rows}</div>
                ) : (
                  <RadioGroup aria-label={q.text} className={shared.choices}>
                    {rows}
                  </RadioGroup>
                ))}
              {q.freeText && (
                <Input
                  size="sm"
                  type={q.secret ? 'password' : 'text'}
                  autoComplete="off"
                  // Beside options it is the "Other" answer; alone it is the whole answer, named by the question.
                  aria-label={rows.length > 0 ? 'Other' : q.text}
                  placeholder={rows.length > 0 ? 'Other answer' : undefined}
                  value={typed[q.key] ?? ''}
                  disabled={locked}
                  onChange={(e) => type(q, e.target.value)}
                />
              )}
            </Stack>
          )
        })}
      </Stack>
      <Stack direction="row" gap="gap-md" align="center">
        <Button hierarchy="primary" size="sm" disabled={locked || !ready} onClick={submit}>
          Send answer
        </Button>
        {many && !locked && (
          <Text variant="body-sm" tone="secondary">
            {answered} of {questions.length} answered
          </Text>
        )}
      </Stack>
    </>
  )
}
