import { Button, Text } from '@orbit/design-system'
import { useAction } from '../state/useAction'
import styles from './ForYou.module.css'

/** The one line a paused Tasks session shows: why it stopped, and Retry, which resumes batching. */
export function PausedLine({ reason, onResume }: { reason: string; onResume(): Promise<unknown> }) {
  const { run, error } = useAction()
  return (
    <div className={styles.paused}>
      <Text variant="body-sm" tone="secondary">
        Tasks is paused: {reason.replace(/\.+$/, '')}.
      </Text>
      <Button hierarchy="ghost" size="xs" onClick={() => void run(onResume)}>
        Retry
      </Button>
      {error && (
        <Text variant="body-sm" tone="system-destructive" role="alert">
          {error}
        </Text>
      )}
    </div>
  )
}
