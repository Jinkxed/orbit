import { useState } from 'react'
import { Text } from '@orbit/design-system'
import { ArrowRight, CircleAlert } from 'lucide-react'
import { useAction } from '../state/useAction'
import { folderName } from '../../shared/folders'
import type { Revision } from '../../shared/portableAgents'
import { managedDate } from './ManagedScheduleFields'
import type { Summary } from './weekly'
import styles from './Agents.module.css'

type Snapshot = NonNullable<Summary['snapshot']>
type Attempt = Snapshot['history'][number]

export type Investigate = (ref: Revision, attemptId: string) => Promise<void>

// Keep the pending start alive when the user changes attempts or closes the panel.
export function useInvestigation(launch?: Investigate) {
  const { busy, error, run } = useAction()
  const [attemptId, setAttemptId] = useState<string>()
  if (!launch) return
  return {
    busy, error, attemptId,
    start: ({ id, revision }: Revision, attempt: string) => run(() => {
      setAttemptId(attempt)
      return launch({ id, revision }, attempt)
    }),
  }
}

export function FailureDetails({ draft, snapshot, attempt, timeZone, investigation }: {
  draft: Revision; snapshot: Snapshot; attempt: Attempt; timeZone: string; investigation: ReturnType<typeof useInvestigation>
}) {
  const reason = attempt.failure || 'Orbit didn’t record an error message for this attempt.'
  const { folder } = attempt
  const active = investigation?.attemptId === attempt.id

  return <section className={styles.failure} aria-label="Failure details">
    <div className={styles.failureHead}>
      <Text as="h3" variant="body-emphasis-sm"><CircleAlert size={14} />Failed</Text>
      <Text as="span" variant="body-xs" tone="secondary">{managedDate(attempt.at, timeZone)}</Text>
      {investigation && <button className={styles.latest} disabled={investigation.busy} onClick={() => void investigation.start(draft, attempt.id)}>
        {active && investigation.busy ? 'Starting…' : 'Investigate'} <ArrowRight size={13} />
      </button>}
    </div>
    <div className={styles.reason}>{reason}</div>
    {folder && folder !== snapshot.folder && <span title={folder}>Original project · {folderName(folder)}</span>}
    {active && investigation?.error && <Text as="div" role="alert" variant="body-sm" tone="system-destructive">{investigation.error}</Text>}
  </section>
}
