import { Fragment, useEffect, useState } from 'react'
import { Button, Text } from '@orbit/design-system'
import { errorMessage } from '../../shared/errors'
import type { StorageKind, StorageLocation } from '../../shared/storage'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { readFailed } from '../state/useSettingsChoice'
import styles from './Settings.module.css'

/** What each location holds, and how to reach it without Orbit. */
const ABOUT: Record<StorageKind, { label: string; how: string }> = {
  claude: {
    label: 'Claude Code sessions',
    how: 'Run claude --resume with the session ID in its folder to reopen it in Terminal. To continue in the Claude app, Open in Claude on its card hands it over with its history.',
  },
  codex: {
    label: 'Codex sessions',
    how: 'Find sessions in the ChatGPT app’s Codex sidebar or list them with codex resume.',
  },
  gemini: {
    label: 'Gemini sessions',
    how: 'Saved by the Antigravity CLI, one folder per session. agy --resume with a session’s id reopens it in a terminal.',
  },
  orbit: {
    label: 'Orbit data',
    how: 'The board, to-dos and Orbit’s working copy of each session’s messages, in one SQLite file (orbit.db).',
  },
}

/**
 * Settings > Export: where each session's record lives and how to reach it without Orbit. Every session is saved by
 * the CLI that ran it, in the folders the Claude and ChatGPT apps read, so nothing needs exporting to leave; each row
 * opens its folder in Finder, and a folder that cannot open says why under its row.
 */
export function ExportSettings({ storage }: { storage: OrbitBridge['storage'] }) {
  const [locations, setLocations] = useState<StorageLocation[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [errors, setErrors] = useState<Partial<Record<StorageKind, string>>>({})
  useEffect(() => {
    let live = true
    storage.locations().then(
      (next) => live && setLocations(next),
      (err: unknown) => live && setListError(readFailed(err)),
    )
    return () => {
      live = false
    }
  }, [storage])

  const reveal = (kind: StorageKind) => {
    setErrors((prev) => ({ ...prev, [kind]: undefined }))
    storage.reveal(kind).catch((err: unknown) => setErrors((prev) => ({ ...prev, [kind]: `Could not open it: ${errorMessage(err)}` })))
  }

  return (
    <div role="group" aria-label="Export" className={styles.group}>
      <Text variant="body-sm" tone="secondary">
        Each session is saved by the CLI that ran it. Your history stays in these folders if you stop using Orbit.
      </Text>
      {listError && <SettingsError error={listError} />}
      {locations?.map(({ kind, path }) => (
        <Fragment key={kind}>
          <div className={styles.row}>
            <Text variant="body-emphasis-sm">
              {ABOUT[kind].label}
            </Text>
            <Button hierarchy="secondary" onClick={() => reveal(kind)} aria-label={`Show ${ABOUT[kind].label} in Finder`}>
              Show in Finder
            </Button>
          </div>
          {/* One block under the row, so the group's spacing comes once, after it. */}
          <div aria-label={`Where ${ABOUT[kind].label} are saved`} role="note">
            <Text variant="body-xs" as="code" className={styles.path}>{path}</Text>
            <Text variant="body-sm" tone="secondary">
              {ABOUT[kind].how}
            </Text>
            {errors[kind] && <SettingsError error={errors[kind]} />}
          </div>
        </Fragment>
      ))}
    </div>
  )
}
