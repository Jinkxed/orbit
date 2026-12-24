import { useMemo } from 'react'
import { DropdownSelect, Text } from '@orbit/design-system'
import { CHROME_KEYS, type ChromeProvider } from '../../shared/chrome'
import { ON_OFF_OPTIONS, readOnOff } from '../../shared/onOff'
import type { OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { PROVIDER_NAME } from '../../shared/providerNames'
import styles from './Settings.module.css'
import { useSettingsChoice } from '../state/useSettingsChoice'

/** What a provider's Chrome line says when Google Chrome is not installed. */
export const CHROME_MISSING = 'Google Chrome is not installed, so sessions start without it.'

/**
 * A provider's Chrome line under its row in Settings > Providers: whether its sessions start able to use Chad's Chrome
 * (Claude's --chrome, Codex's ChatGPT browser runtime). On by default; while Google Chrome is not installed
 * (`installed` false), sessions start without it, which the line says.
 */
export function ChromeLine({ provider, settings, installed }: { provider: ChromeProvider; settings: OrbitBridge['settings']; installed: boolean | null }) {
  const key = CHROME_KEYS[provider]
  const read = useMemo(() => readOnOff(key), [key])
  const { value, ready, write, error } = useSettingsChoice(settings, 'on', read)
  return (
    <>
      <div className={styles.line}>
        <Text variant="body-sm" tone="tertiary">
          Chrome
        </Text>
        {ready && (
          <DropdownSelect
            name={`Chrome in ${PROVIDER_NAME[provider]} sessions`}
            options={ON_OFF_OPTIONS}
            value={value}
            onValueChange={(next) => write(next, [[key, next]])}
            hierarchy="secondary"
          />
        )}
        {installed === false ? (
          <Text variant="body-sm" tone="tertiary" role="status">
            {CHROME_MISSING}
          </Text>
        ) : (
          <Text variant="body-sm" tone="secondary">Allow new sessions to use Google Chrome.</Text>
        )}
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}
