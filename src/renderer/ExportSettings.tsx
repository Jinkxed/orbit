import { Fragment, useEffect, useState } from 'react'
import { Button, Text } from '@orbit/design-system'
import { errorMessage } from '../shared/errors'
import type { StorageKind, StorageLocation } from '../shared/storage'
import type { OrbitBridge } from '../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { readFailed } from './state/useSettingsChoice'
import styles from './Settings.module.css'

/** What each location holds, and how to reach it without Orbit. */
const ABOUT: Record<StorageKind, { label: string; how: string }> = {
  claude: {
    label: 'Claude Code sessions',
    how: 'Saved by Claude Code; claude --resume with a session’s id, run in the session’s folder, reopens it in a terminal. The Claude app lists one once you open it there: Open in Claude on its card hands it over, history and all.',
  },
  codex: {
    label: 'Codex sessions',
    how: 'Saved by Codex. They already show in the ChatGPT app’s Codex sidebar, and codex resume lists them.',
  },
  gemini: {
    label: 'Gemini sessions',
    how: 'Saved by the Antigravity CLI, one folder per session. agy --resume with a session’s id reopens it in a terminal.',
  },
  orbit: {
    label: 'Orbit data',
    how: 'Goals, the board, to-dos, decisions and Orbit’s working copy of each session’s messages, in one SQLite file (orbit.db).',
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
        Every session is saved by the CLI that ran it, in the same folders the Claude and ChatGPT apps use. If you stop
        using Orbit, your sessions stay where they are.
      </Text>
      {listError && <SettingsError error={listError} />}
      {locations?.map(({ kind, path }) => (
        <Fragment key={kind}>
          <div className={styles.row}>
            <Text variant="body-sm" tone="secondary">
              {ABOUT[kind].label}
            </Text>
            <Button hierarchy="secondary" size="xs" onClick={() => reveal(kind)} aria-label={`Show ${ABOUT[kind].label} in Finder`}>
              Show in Finder
            </Button>
          </div>
          {/* One block under the row, so the group's spacing comes once, after it. */}
          <div aria-label={`Where ${ABOUT[kind].label} are saved`} role="note">
            <Text variant="body-sm" tone="tertiary">
              {path}
            </Text>
            <Text variant="body-sm" tone="tertiary">
              {ABOUT[kind].how}
            </Text>
            {errors[kind] && <SettingsError error={errors[kind]} />}
          </div>
        </Fragment>
      ))}
    </div>
  )
}
