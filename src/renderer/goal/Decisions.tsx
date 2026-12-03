import { httpUrl } from '../../shared/urls'
import { Button, Input, Stack, Text } from '@orbit/design-system'
import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Decision } from '../../shared/types'
import { useAction } from '../state/useAction'
import { GeneratedTag, MadeBy } from './Generated'
import { GoalSection } from './GoalSection'
import styles from './Decisions.module.css'
import shared from './shared.module.css'

export interface DecisionsProps {
  /** Confirmed decisions and open candidates of the goal, as the bridge lists them. */
  decisions: Decision[]
  /** Records one of Chad's own decisions. Resolves once stored; a rejection keeps the typed text. */
  onRecord(text: string): Promise<unknown>
  /** Confirms a candidate, with Chad's edited text when given. */
  onConfirm(id: string, text?: string): Promise<unknown>
  onDismiss(id: string): Promise<unknown>
  /** Opens an evidence link in the default browser. */
  onOpenExternal(url: string): void
}

/**
 * The goal's decisions: Chad's first ("Your decision"), then generated candidates ("Generated") he can confirm,
 * edit or dismiss. The label follows who wrote the text, so generated text never reads as his. Decision text is
 * shown verbatim.
 */
export function Decisions({ decisions, onRecord, onConfirm, onDismiss, onOpenExternal }: DecisionsProps) {
  const own = decisions.filter((d) => d.state === 'confirmed')
  const candidates = decisions.filter((d) => d.state === 'candidate')
  return (
    <GoalSection id="decisions-heading" title="Decisions">
      {own.length > 0 && (
        <ul aria-label="Your decisions" className={shared.list}>
          {own.map((d) => (
            <li key={d.id} className={styles.item} data-decision-id={d.id}>
              <Text variant="body-md" className={shared.verbatim}>
                {d.text}
              </Text>
              <Evidence decision={d} onOpenExternal={onOpenExternal} />
              <MadeBy decision={d} />
            </li>
          ))}
        </ul>
      )}
      {candidates.length > 0 && (
        <ul aria-label="Generated decisions" className={shared.list}>
          {candidates.map((d) => (
            <Candidate key={d.id} decision={d} onConfirm={onConfirm} onDismiss={onDismiss} onOpenExternal={onOpenExternal} />
          ))}
        </ul>
      )}
      <RecordDecision onRecord={onRecord} />
    </GoalSection>
  )
}

/**
 * The sources a decision was checked against; each opens in the default browser, never in the app. The labels and
 * links are model-written, so they keep a Generated marker even when Chad has confirmed the decision itself.
 */
function Evidence({ decision, onOpenExternal }: { decision: Decision; onOpenExternal: DecisionsProps['onOpenExternal'] }) {
  if (decision.evidence.length === 0) return null
  return (
    <Text variant="body-sm" tone="secondary" className={styles.evidence}>
      <GeneratedTag /> Checked against{' '}
      {decision.evidence.map((e, i) => (
        <span key={i}>
          {i > 0 && ', '}
          {httpUrl(e.url) ?  (
            <a
              href={e.url}
              className={`${shared.link} ${shared.verbatim}`}
              onClick={(event) => {
                event.preventDefault()
                onOpenExternal(e.url)
              }}
            >
              {e.label}
            </a>
          ) : (
            // Only http(s) sources become links; anything else is shown as its label, never opened.
            <span className={shared.verbatim}>{e.label}</span>
          )}
        </span>
      ))}
    </Text>
  )
}

function Candidate({
  decision,
  onConfirm,
  onDismiss,
  onOpenExternal,
}: {
  decision: Decision
  onConfirm: DecisionsProps['onConfirm']
  onDismiss: DecisionsProps['onDismiss']
  onOpenExternal: DecisionsProps['onOpenExternal']
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const { run, busy, error } = useAction()

  const confirm = () => {
    const text = editing?.trim()
    // An emptied edit confirms nothing (the button is disabled; Enter must not confirm the original instead).
    if (editing !== null && !text) return
    void run(() => (text ? onConfirm(decision.id, text) : onConfirm(decision.id)))
  }

  return (
    <li className={styles.item} data-decision-id={decision.id}>
      {editing === null ? (
        <Text variant="body-md" className={shared.verbatim}>
          {decision.text}
        </Text>
      ) : (
        <Input
          size="sm"
          aria-label="Decision text"
          value={editing}
          disabled={busy}
          onChange={(e) => setEditing(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') confirm()
            if (e.key === 'Escape') setEditing(null)
          }}
        />
      )}
      <Evidence decision={decision} onOpenExternal={onOpenExternal} />
      <Stack direction="row" gap="gap-sm" align="center" wrap>
        <MadeBy decision={decision} />
        <Button hierarchy="secondary" size="xs" disabled={busy || editing?.trim() === ''} onClick={confirm}>
          Confirm
        </Button>
        {editing === null ? (
          <Button hierarchy="tertiary" size="xs" disabled={busy} onClick={() => setEditing(decision.text)}>
            Edit
          </Button>
        ) : (
          <Button hierarchy="tertiary" size="xs" disabled={busy} onClick={() => setEditing(null)}>
            Cancel
          </Button>
        )}
        <Button hierarchy="tertiary" size="xs" disabled={busy} onClick={() => void run(() => onDismiss(decision.id))}>
          Dismiss
        </Button>
      </Stack>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </li>
  )
}

function RecordDecision({ onRecord }: { onRecord: DecisionsProps['onRecord'] }) {
  const [text, setText] = useState('')
  const { run, busy, error } = useAction()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const value = text.trim()
    if (!value) return
    void run(async () => {
      await onRecord(value)
      setText('')
    })
  }

  return (
    <form onSubmit={submit} className={styles.record}>
      <Stack direction="row" gap="gap-sm" align="center">
        <Input
          size="sm"
          className={styles.recordInput}
          aria-label="Record a decision"
          placeholder="Record a decision"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit" hierarchy="secondary" size="sm" disabled={busy || !text.trim()}>
          Record
        </Button>
      </Stack>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </form>
  )
}
