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
  return <section className={styles.failure} aria-label="Failure details">
    <div className={styles.failureHead}>
      <Text as="h3" variant="body-emphasis-sm"><CircleAlert size={14} />Failed</Text>
      <Text as="span" variant="body-xs" tone="secondary">{managedDate(attempt.at, timeZone)}</Text>
    </div>
    <FailureBody draft={draft} attempt={attempt} folder={snapshot.folder} investigation={investigation} />
  </section>
}

export function FailureBody({ draft, attempt, folder, investigation }: {
  draft?: Revision
  attempt: Pick<Attempt, 'id' | 'failure' | 'folder'>
  folder?: string
  investigation?: ReturnType<typeof useInvestigation>
}) {
  const active = investigation?.attemptId === attempt.id
  return <>
    <div className={styles.reason}>{attempt.failure || 'Orbit didn’t record an error message for this attempt.'}</div>
    {attempt.folder && attempt.folder !== folder &&
      <span title={attempt.folder}>Original project · {folderName(attempt.folder)}</span>}
    {active && investigation?.error && <Text as="div" role="alert" variant="body-sm" tone="system-destructive">{investigation.error}</Text>}
    {draft && investigation && <button className={styles.latest} disabled={investigation.busy} onClick={() => void investigation.start(draft, attempt.id)}>
      {active && investigation.busy ? 'Starting…' : 'Investigate'} <ArrowRight size={13} />
    </button>}
  </>
}
