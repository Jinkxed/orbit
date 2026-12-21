import { Button, Stack, Text } from '@orbit/design-system'
import { Check, Clock3, Infinity as Forever, ShieldQuestion } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import styles from './PendingCard.module.css'

export function ApprovalHeading({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <Stack direction="row" gap="padding-md" align="center">
      <span className={styles.shield}><ShieldQuestion size={19} aria-hidden /></span>
      <Stack gap="gap-xs">
        <Text variant="body-emphasis-sm" tone="inherit" className={styles.waiting}>Needs you</Text>
        <Text variant="body-emphasis-md" className={styles.verbatim}>{title}</Text>
        {children}
      </Stack>
    </Stack>
  )
}

interface Grant {
  scope: string
  send(): void
}

interface Actions {
  locked: boolean
  accept: () => void
  decline: () => void
  decisions?: { accept: string; decline: string }
  acceptDisabled?: boolean
  declineDisabled?: boolean
  grantsDisabled?: boolean
  session?: Grant | undefined
  always?: Grant | undefined
}

/** Keep the grant outside its button so the exact rule wraps, stays selectable and retains its case. */
export function ApprovalControls({ locked, accept, decline, decisions, acceptDisabled, declineDisabled, grantsDisabled, session, always }: Actions) {
  const sessionId = useId()
  const alwaysId = useId()
  const same = session && always && session.scope === always.scope
  return (
    <Stack gap="padding-sm" className={styles.actions}>
      {session && (
        <Text id={sessionId} variant="body-sm" tone="secondary" className={styles.verbatim} data-testid="session-scope">
          {same ? 'If remembered' : 'For this session'}: {session.scope}
        </Text>
      )}
      {always && !same && (
        <Text id={alwaysId} variant="body-sm" tone="secondary" className={styles.verbatim} data-testid="always-scope">
          Always allow: {always.scope}
        </Text>
      )}
      <div className={styles.buttons}>
        <Button hierarchy="primary" startIcon={<Check />} disabled={locked || acceptDisabled} onClick={accept}>
          {decisions?.accept ?? 'Allow once'}
        </Button>
        {session && (
          <Button startIcon={<Clock3 />} aria-describedby={sessionId} disabled={locked || grantsDisabled} onClick={session.send}>
            Allow for session
          </Button>
        )}
        {always && (
          <Button startIcon={<Forever />} aria-describedby={same ? sessionId : alwaysId} disabled={locked || grantsDisabled} onClick={always.send}>
            Always allow
          </Button>
        )}
        <Button hierarchy="tertiary" disabled={locked || declineDisabled} onClick={decline}>
          {decisions?.decline ?? 'Deny'}
        </Button>
      </div>
    </Stack>
  )
}
