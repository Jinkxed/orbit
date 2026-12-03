import { Button, Stack, Text } from '@orbit/design-system'
import { useState } from 'react'
import { allowShown, type OutsideApproval, type OutsideApprovalAnswer, type OutsideApprovalResult } from '../../shared/outsideApproval'
import { StatusLabel } from '../board/status'
import { PROVIDER_LABEL } from '../composer/send'
import pending from '../goal/PendingCard.module.css'
import { useAnswerOnce } from '../state/useAnswerOnce'
import styles from './OutsideApprovalCard.module.css'

export interface OutsideApprovalCardProps {
  approval: OutsideApproval
  /**
   * Resolves with what answering did. A rejection means it was not sent and may be tried again. `sawFull`: the whole
   * input was opened before answering.
   */
  onAnswer(answer: OutsideApprovalAnswer, sawFull: boolean): Promise<OutsideApprovalResult>
  /** Fetches the whole input of a cut request (Show full input); null when it no longer waits. */
  loadFull(): Promise<string | null>
}

/**
 * A tool approval a session waits on where it runs, answered from Orbit: the same box as a run's PendingCard (Needs
 * you, the tool, the exact command or paths, why, where). It answers once and every button locks after that. Always
 * allow shows only when the session offers a grant (Claude), with the grant spelled out beside it. What Chad allows is
 * what he sees: when the preview cuts the input, the box says so and Allow once and Always allow stay off until he
 * opens the full input; an input too long to show can only be denied here. The request's text is untrusted and
 * shown as text only, exactly as it would run (main writes out invisible characters).
 */
export function OutsideApprovalCard({ approval, onAnswer, loadFull }: OutsideApprovalCardProps) {
  const app = PROVIDER_LABEL[approval.provider]
  const answer = useAnswerOnce((result: OutsideApprovalResult) =>
    result.ok
      ? { settled: 'Sent' }
      : result.reason === 'gone'
        ? { settled: `No longer waiting: answer it in ${app}` }
        : { error: 'Open the full input before allowing' },
  )
  // The whole input once Show full input fetched it; null until then.
  const [full, setFull] = useState<string | null>(null)
  const [fullError, setFullError] = useState<string | null>(null)
  const expanded = full !== null
  const mayAllow = allowShown(approval, expanded)
  const send = (a: OutsideApprovalAnswer) => answer.send(() => onAnswer(a, expanded))
  const showFull = () => {
    setFullError(null)
    loadFull().then(
      (text) => (text === null ? setFullError(`No longer waiting: answer it in ${app}`) : setFull(text)),
      () => setFullError('Could not load the full input. Try again.'),
    )
  }

  return (
    <Stack gap="gap-md" role="group" aria-label="Needs you" className={pending.box}>
      <Stack direction="row" gap="gap-sm" align="center">
        <StatusLabel status="needs_you" />
        <Text variant="body-emphasis-md" className={pending.verbatim}>
          {approval.tool}
        </Text>
      </Stack>
      <Stack gap="gap-xs">
        {(expanded ? [full] : approval.details).map((d, i) => (
          // Focusable so a long input scrolls from the keyboard; unlabeled, so a screen reader reads the input itself.
          <pre
            key={i}
            className={`${pending.verbatim} ${pending.command} ${styles.detail}`}
            tabIndex={0}
            data-testid={expanded ? 'full-input' : undefined}
          >
            {d}
          </pre>
        ))}
        {approval.cut && !expanded && (
          <Stack direction="row" gap="gap-sm" align="center" wrap>
            <Text variant="body-sm" tone="system-destructive" role="note">
              {approval.expandable ? approval.cut : `${approval.cut}. Allow it in ${app}`}
            </Text>
            {approval.expandable && (
              <Button hierarchy="tertiary" size="xs" onClick={showFull}>
                Show full input
              </Button>
            )}
          </Stack>
        )}
        {fullError && (
          <Text variant="body-sm" tone="system-destructive" role="alert">
            {fullError}
          </Text>
        )}
        {approval.cwd && (
          <Text variant="body-sm" tone="secondary" className={pending.verbatim}>
            {approval.cwd}
          </Text>
        )}
        {approval.reason && !expanded && (
          <Text variant="body-sm" tone="secondary" className={pending.verbatim}>
            {approval.reason}
          </Text>
        )}
        {approval.always && (
          // Outside the button: the design-system Button title-cases its label, and a grant must read exactly.
          <Text variant="body-sm" tone="secondary" className={pending.verbatim} data-testid="always-scope">
            Always allow: {approval.always}
          </Text>
        )}
      </Stack>
      <Stack direction="row" gap="gap-sm" wrap>
        <Button hierarchy="primary" size="sm" disabled={answer.locked || !mayAllow} onClick={() => send('allow')}>
          Allow once
        </Button>
        {approval.always && (
          <Button hierarchy="secondary" size="sm" disabled={answer.locked || !mayAllow} onClick={() => send('always')}>
            Always allow
          </Button>
        )}
        <Button hierarchy="secondary" size="sm" disabled={answer.locked} onClick={() => send('deny')}>
          Deny
        </Button>
      </Stack>
      {answer.status && (
        <Text variant="body-sm" tone={answer.isError ? 'system-destructive' : 'secondary'} role="status">
          {answer.status}
        </Text>
      )}
    </Stack>
  )
}
