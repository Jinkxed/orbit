import { Text } from '@orbit/design-system'
import { memo, useEffect, useState } from 'react'
import { dayLabel } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import type { ReleaseNotes } from '../../shared/notifications'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { ReleaseNoteLines } from '../ReleaseNoteLines'
import { useToday } from '../state/useToday'
import styles from './Settings.module.css'

/** The history each bridge gave, read once: it cannot change while Orbit runs. A read that fails is tried again next time. */
const histories = new WeakMap<OrbitBridge['releaseNotes'], Promise<ReleaseNotes>>()
function historyOf(releaseNotes: OrbitBridge['releaseNotes']): Promise<ReleaseNotes> {
  let read = histories.get(releaseNotes)
  if (!read) {
    read = releaseNotes.list()
    histories.set(releaseNotes, read)
    read.catch(() => histories.delete(releaseNotes))
  }
  return read
}

/**
 * Settings > Release notes: every release this copy of Orbit carries, newest first, each its version and date over its
 * notes. A build without the history (a dev build) says where the notes come from; one whose history did not read says
 * why.
 */
export const ReleaseNotesSettings = memo(function ReleaseNotesSettings({ releaseNotes }: { releaseNotes: OrbitBridge['releaseNotes'] }) {
  const [history, setHistory] = useState<ReleaseNotes | null>(null)
  const [error, setError] = useState<string | null>(null)
  const today = useToday()
  useEffect(() => {
    let live = true
    historyOf(releaseNotes).then(
      (h) => live && setHistory(h),
      (err: unknown) => live && setError(errorMessage(err)),
    )
    return () => {
      live = false
    }
  }, [releaseNotes])

  if (error) return <SettingsError error={`Could not read the release notes: ${error}`} />
  if (history === null) return null
  if (history.error) return <SettingsError error={history.error} />
  if (history.releases === null) return <Text variant="body-sm">Release notes come with released builds of Orbit.</Text>
  return (
    <>
      {history.releases.map((r) => (
        <section key={r.version} aria-label={`Orbit ${r.version}`} className={styles.release}>
          <Text variant="body-emphasis-sm" as="h3">
            {r.version}{' '}
            <Text tone="tertiary" as="span">
              {dayLabel(r.date, today, true)}
            </Text>
          </Text>
          <ReleaseNoteLines notes={r.notes} />
        </section>
      ))}
    </>
  )
})
