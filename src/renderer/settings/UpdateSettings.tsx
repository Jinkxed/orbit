import { Button, Text } from '@orbit/design-system'
import { useEffect, useState } from 'react'
import type { OrbitBridge, UpdateState } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { useAction } from '../state/useAction'
import { useUpdateState } from '../state/useUpdateState'
import styles from './Settings.module.css'

/**
 * What the line under the row says; nothing until there is something to say. A download that failed says so in the
 * error line instead, so "up to date" is never said over it.
 */
const statusLine = (state: UpdateState, checked: boolean): string | null => {
  const parts = [
    state.ready !== null && `Orbit ${state.ready} is ready. Restart checks for a newer version before installing.`,
    state.downloading !== null && `Downloading Orbit ${state.downloading}.`,
  ].filter(Boolean)
  if (parts.length > 0) return parts.join(' ')
  return checked && state.failed === null ? 'Orbit is up to date.' : null
}

/**
 * Settings > General's Updates row: the running version, and Check for updates, which looks for the newest release now
 * and starts downloading it. Once an update is downloaded the button restarts into it (as the navigation's update
 * badge does), and the line under the row says where the update stands.
 */
export function UpdateSettings({ bridge, onInstall }: { bridge: Pick<OrbitBridge, 'updates' | 'onChange'>; onInstall(): Promise<void> }) {
  const [version, setVersion] = useState<string | null>(null)
  const state = useUpdateState(bridge)
  // Chad checked in this visit, and the check answered: "up to date" is said only then.
  const [checked, setChecked] = useState(false)
  const { run, busy, error } = useAction()
  // The restart's own: onInstall puts any failure on the shell's error line, never this row's check error.
  const restart = useAction()

  useEffect(() => {
    let live = true
    void bridge.updates.version().then((v) => live && setVersion(v))
    return () => {
      live = false
    }
  }, [bridge])

  // A download the check started also comes as an 'update' event, which the state above takes.
  const check = () => {
    setChecked(false)
    void run(() => bridge.updates.check().then(() => setChecked(true)))
  }

  const status = statusLine(state, checked)
  return (
    <>
      <div className={styles.row}>
        <Text variant="body-emphasis-sm">
          {version === null ? 'Version' : `Version ${version}`}
        </Text>
        {state.ready !== null ? (
          <Button hierarchy="secondary" onClick={() => void restart.run(onInstall)} disabled={restart.busy}>
            Restart to update
          </Button>
        ) : (
          <Button hierarchy="secondary" onClick={check} disabled={busy}>
            {busy ? 'Checking…' : 'Check for updates'}
          </Button>
        )}
      </div>
      {/* One block under the row, so the group's spacing comes once, after it. */}
      {(status || error || state.failed) && (
        <div>
          {status && (
            <Text variant="body-sm" tone="tertiary" role="status">
              {status}
            </Text>
          )}
          {error && <SettingsError error={`Could not check for updates: ${error}`} />}
          {state.failed && <SettingsError error={state.failed} />}
        </div>
      )}
    </>
  )
}
