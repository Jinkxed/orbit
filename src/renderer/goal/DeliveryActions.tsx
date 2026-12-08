import { Button, HStack, Text } from '@orbit/design-system'
import { START_NEW_RUN } from '../../shared/runs'
import type { DeliveryAction } from '../../shared/types'
import { useAction } from '../state/useAction'

/**
 * Send again and Dismiss on a message Orbit cannot confirm was delivered, as the goal's run log and a session's thread
 * offer them: `onResolve` is Chad's choice (absent: only the note). Without `canResend`, only Dismiss, and why. A
 * failed choice says why under the buttons.
 */
export function DeliveryActions({ canResend, onResolve }: { canResend: boolean; onResolve?: (action: DeliveryAction) => Promise<unknown> }) {
  const { run, busy, error } = useAction()
  return (
    <>
      {!canResend && (
        <Text variant="body-sm" tone="secondary">
          {START_NEW_RUN}
        </Text>
      )}
      {onResolve && (
        <HStack gap="gap-sm">
          {canResend && (
            <Button hierarchy="ghost" size="xs" disabled={busy} onClick={() => void run(() => onResolve('resend'))}>
              Send again
            </Button>
          )}
          <Button hierarchy="ghost" size="xs" disabled={busy} onClick={() => void run(() => onResolve('dismiss'))}>
            Dismiss
          </Button>
        </HStack>
      )}
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </>
  )
}
