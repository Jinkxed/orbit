import { Button, Input, InputControlItem, RadioGroup, Stack, Text } from '@orbit/design-system'
import { useState } from 'react'
import { describePending, DOT_CONFIRMATION_CHANGED, promptVersion } from '../../shared/pendingPrompt'
import type { QuestionView } from '../../shared/pendingPrompt'
import type { AnswerResult, PendingRequest, RequestAnswer } from '../../shared/types'
import { StatusLabel } from '../board/status'
import { imagesInText } from '../../shared/localImages'
import { LocalImageRow } from '../thread/LocalImages'
import { useAnswerOnce } from '../state/useAnswerOnce'
import styles from './PendingCard.module.css'
import shared from './shared.module.css'

export interface PendingCardProps {
  pending: PendingRequest
  /** Resolves with the IPC result. A rejection means the answer was not delivered and may be retried. */
  onAnswer(answer: RequestAnswer): Promise<AnswerResult>
  /** The folder the asking session runs in, where a relative image path in a question is; null when unknown. */
  folder: string | null
}

/** An approval or question the CLI is waiting on. It answers once; every control locks after that. */
export function PendingCard({ pending, onAnswer, folder }: PendingCardProps) {
  // Answering locks the card; a failed send unlocks it again, and so does a refusal of the version it showed (the
  // request changed meanwhile: the card now shows the new one, to answer again).
  const answer = useAnswerOnce((result: AnswerResult) =>
    result.ok ? { settled: 'Sent' } : result.reason === 'changed' ? { error: DOT_CONFIRMATION_CHANGED } : { settled: result.reason === 'expired' ? 'Expired' : 'Already answered' },
  )
  const locked = answer.locked || pending.state !== 'open'
  const view = describePending(pending)
  const send = (a: RequestAnswer) => {
    if (locked) return
    // An approval names the version it answers, the one this render shows, so one that changed since is never answered by it.
    const version = a.kind === 'approval' ? promptVersion(pending.prompt) : null
    answer.send(() => onAnswer(a.kind === 'approval' && version !== null ? { ...a, version } : a))
  }

  return (
    <Stack gap="gap-md" role="group" aria-label="Needs you" className={styles.box}>
      <Stack direction="row" gap="gap-sm" align="center">
        <StatusLabel status="needs_you" />
        {view.kind === 'approval' && <Text variant="body-emphasis-md">{view.title}</Text>}
      </Stack>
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
  return (
    <>
      <Stack gap="gap-xs">
        {view.details.map((d, i) => (
          <Stack key={i} gap="gap-xs">
            {d.label && (
              <Text variant="body-md" className={styles.verbatim}>
                {d.label}
              </Text>
            )}
            {d.code !== undefined && <pre className={`${styles.verbatim} ${styles.command}`}>{d.code}</pre>}
          </Stack>
        ))}
        {view.cwd && (
          <Text variant="body-sm" tone="secondary" className={styles.verbatim}>
            {view.cwd}
          </Text>
        )}
        {view.reason && (
          <Text variant="body-sm" tone="secondary" className={styles.verbatim}>
            {view.reason}
          </Text>
        )}
        {view.sessionScope && (
          // Outside the button: the design-system Button title-cases its label, and a grant must read exactly.
          <Text variant="body-sm" tone="secondary" className={styles.verbatim} data-testid="session-scope">
            For this session: {view.sessionScope}
          </Text>
        )}
      </Stack>
      {/* Its own words on accept and decline (Allow and Deny, or the dot's Approve and Decline); accept is off, with
          why under the buttons, when it cannot answer from here. */}
      <Stack gap="gap-xs">
        <Stack direction="row" gap="gap-sm" wrap>
          <Button hierarchy="primary" size="sm" disabled={locked || !!view.acceptBlocked} onClick={() => send({ kind: 'approval', decision: 'accept' })}>
            {view.decisions.accept}
          </Button>
          <Button hierarchy="secondary" size="sm" disabled={locked} onClick={() => send({ kind: 'approval', decision: 'decline' })}>
            {view.decisions.decline}
          </Button>
          {view.sessionScope && (
            <Button hierarchy="tertiary" size="sm" disabled={locked} onClick={() => send({ kind: 'approval', decision: 'acceptForSession' })}>
              Allow for session
            </Button>
          )}
        </Stack>
        {view.acceptBlocked && (
          <Text variant="body-sm" tone="secondary">
            {view.acceptBlocked}
          </Text>
        )}
      </Stack>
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
