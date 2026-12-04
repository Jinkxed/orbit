import { Button, Stack, Text } from '@orbit/design-system'
import type { NextStepAsk } from '../../shared/thread'
import { StatusLabel } from '../board/status'
import pending from '../goal/PendingCard.module.css'
import shared from '../goal/shared.module.css'
import { useAnswerOnce } from '../state/useAnswerOnce'
import { imagesInText } from '../../shared/localImages'
import { LocalImageRow } from './LocalImages'

export interface NextStepCardProps {
  ask: NextStepAsk
  /** Sends a picked answer as the reply; a rejection means it was not sent and may be picked again. */
  onPick(label: string): Promise<unknown>
  /** A reply cannot go now (the composer says why). */
  disabled: boolean
  /** A reply is held until the session is quiet where it runs, not sent at once (shown under the thread). */
  held: boolean
  /** The session's folder, where a relative image path in the question is. */
  folder: string | null
}

/**
 * The question a session's last turn ended on in its app's next-step box, answered from Orbit: the same box as an
 * approval (Needs you), the question, and the answers the app offers, each sending its label as the reply, as picking
 * it in the app does. It answers once; the box goes when the reply reaches the session. A question with no answers to
 * pick is answered in the composer. The agent's words show exactly as written.
 */
export function NextStepCard({ ask, onPick, disabled, held, folder }: NextStepCardProps) {
  const answer = useAnswerOnce(() => ({ settled: held ? 'Held: it goes when the session is quiet' : 'Sent' }))
  return (
    <Stack gap="gap-md" role="group" aria-label="Needs you" className={pending.box}>
      <StatusLabel status="needs_you" />
      <Text variant="body-emphasis-md" className={pending.verbatim}>
        {ask.text}
      </Text>
      {/* The images the question and its answers name, above the answers: a "pick one" shows its choices. */}
      <LocalImageRow images={imagesInText([ask.text, ...ask.actions], folder)} />
      {ask.actions.length > 0 && (
        <Stack direction="row" gap="gap-sm" wrap>
          {ask.actions.map((label, i) => (
            // By position: two answers may read alike.
            <Button
              key={i}
              hierarchy={i === 0 ? 'primary' : 'secondary'}
              size="sm"
              className={shared.verbatimControl}
              disabled={answer.locked || disabled}
              onClick={() => answer.send(() => onPick(label))}
            >
              {label}
            </Button>
          ))}
        </Stack>
      )}
      {answer.status && (
        <Text variant="body-sm" tone={answer.isError ? 'system-destructive' : 'secondary'} role="status">
          {answer.status}
        </Text>
      )}
    </Stack>
  )
}
