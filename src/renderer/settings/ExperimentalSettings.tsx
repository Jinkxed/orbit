import { Button, DropdownSelect, HStack, Text } from '@orbit/design-system'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, type DotStatus } from '../../shared/dot'
import { ON_OFF_OPTIONS, readOnOff } from '../../shared/onOff'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import styles from './Settings.module.css'
import { useAction } from '../state/useAction'
import { useDot } from '../state/useDot'
import { useSettingsChoice } from '../state/useSettingsChoice'
import type { WindowSettingKey } from '../../shared/settingKeys'

/** What Experimental says about the dot, on or off: how Orbit reaches it, and what that means. */
export const DOT_DISCLOSURE = "Uses ChatGPT's unpublished interface, so it may stop working at any time."

/** What the updates line says it sends. */
export const DOT_UPDATES_NOTE = 'Tells your dot, by title, when a session needs you or is done, and the text of new agent tasks.'

/** The dot's state line while its setting is on. */
export function dotStatusLine(status: DotStatus): string {
  switch (status.state) {
    case 'ready':
      return status.live === false ? `Connected to ${status.name}, checking for messages every minute` : `Connected to ${status.name}`
    case 'looking':
      return 'Looking for your dot'
    case 'none':
      return 'No dot on this ChatGPT account'
    case 'off':
      return 'Sign in to Codex in the ChatGPT app to find your dot'
    case 'error':
      return status.error
  }
}

const readEnabled = readOnOff(DOT_ENABLED_KEY)
const readUpdates = readOnOff(DOT_UPDATES_KEY)

/**
 * Settings > Experimental: the ChatGPT dot. Its switch (unset reads as On: Orbit looks for a dot whenever Codex is
 * signed in), where it stands while on (dotStatusLine, kept current by the dot's change events), with Try again on a
 * failure, and what reaching it costs (DOT_DISCLOSURE). While on, a second switch turns Orbit's updates to the dot on
 * or off.
 */
export function ExperimentalSettings({ settings }: { settings: OrbitBridge['settings'] }) {
  const enabled = useSettingsChoice(settings, 'on', readEnabled)
  const on = enabled.value === 'on'
  return (
    <div role="group" aria-label="Experimental" className={styles.group}>
      <OnUnlessOffRow label="ChatGPT dot" settingKey={DOT_ENABLED_KEY} choice={enabled} />
      {on && <DotState />}
      <Text variant="body-sm" tone="tertiary">
        {DOT_DISCLOSURE}
      </Text>
      {enabled.error && <SettingsError error={enabled.error} />}
      {on && <DotUpdates settings={settings} />}
    </div>
  )
}

/** Where the dot stands, with Try again when it failed, and what failed in a part that does not stop it (its warning). */
function DotState() {
  const { status, refresh } = useDot()
  const { run, busy, error } = useAction()
  if (!status) return null
  const failed = status.state === 'error'
  return (
    <div>
      <HStack gap="gap-lg" align="center">
        <Text variant="body-sm" tone={failed ? 'system-warning' : 'secondary'} role="status">
          {dotStatusLine(status)}
        </Text>
        {failed && (
          <Button hierarchy="secondary" disabled={busy} onClick={() => void run(refresh)}>
            Try again
          </Button>
        )}
      </HStack>
      {status.state === 'ready' && status.warning && (
        <Text variant="body-sm" tone="system-warning" role="alert">
          {status.warning}
        </Text>
      )}
      {error && <SettingsError error={`Could not look again: ${error}`} />}
    </div>
  )
}

/** The Updates to your dot row: on unless turned off. */
function DotUpdates({ settings }: { settings: OrbitBridge['settings'] }) {
  const updates = useSettingsChoice(settings, 'on', readUpdates)
  return (
    <>
      <OnUnlessOffRow label="Updates to your dot" settingKey={DOT_UPDATES_KEY} choice={updates} />
      <Text variant="body-sm" tone="tertiary">
        {DOT_UPDATES_NOTE}
      </Text>
      {updates.error && <SettingsError error={updates.error} />}
    </>
  )
}

/**
 * A settings row that turns the setting `settingKey` on or off (read with readOnOff, on unless turned off): its label,
 * then its On/Off choice once the stored value is read. The choice's error shows where its caller puts it.
 */
function OnUnlessOffRow({ label, settingKey, choice }: { label: string; settingKey: WindowSettingKey; choice: ReturnType<typeof useSettingsChoice<string>> }) {
  return (
    <div className={styles.row}>
      <Text variant="body-emphasis-sm">
        {label}
      </Text>
      {choice.ready && (
        <DropdownSelect
          name={label}
          options={ON_OFF_OPTIONS}
          value={choice.value}
          onValueChange={(next) => choice.write(next, [[settingKey, next]])}
          hierarchy="secondary"
        />
      )}
    </div>
  )
}
