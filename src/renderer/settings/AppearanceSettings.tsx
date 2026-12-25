import { InputControlItem, RadioGroup, Text } from '@orbit/design-system'
import type { ThemeLevel } from '../../shared/themes'
import type { OrbitBridge } from '../../shared/types'
import { AppearancePreview } from '../AppearancePreview'
import styles from './Settings.module.css'
import { SettingsError } from './HousekeepingPicker'
import { useAppearanceChoices } from '../useAppearanceChoices'

/**
 * The Appearance section of Settings, built from the registered theme levels: each a list of its built-in and file
 * themes, darks then lights, beside the preview, so clicking down a list (or arrowing through it) shows each theme
 * there at once. A pick is saved at once (keeping the other levels' choices) and the app restyles when the setting
 * changes; a failed write shows the choice as it still is, with why. Every rejected theme file is listed by name.
 * `only` lists one level alone (first-run setup's color themes), with only the rejected files that name it.
 * `onSaving` hears whether a pick is still being written, so a step around it can wait before moving on; `disabled`
 * locks the lists while that step moves on.
 */
export function AppearanceSettings({
  settings,
  only,
  onSaving,
  disabled,
}: {
  settings: OrbitBridge['settings']
  only?: ThemeLevel
  onSaving?(saving: boolean): void
  disabled?: boolean
}) {
  const { levels, timestamps, fileErrors, pick, error } = useAppearanceChoices(settings, only, onSaving)
  if (!timestamps && levels.length === 0 && fileErrors.length === 0) return null
  return (
    <div className={styles.appearance}>
      {/* Over both panes, out of their scroll: a failed pick far down a list still says why it snapped back. */}
      {(error || fileErrors.length > 0) && (
        <div className={styles.appearanceErrors}>
          {error && <SettingsError error={error} />}
          {fileErrors.map(({ file, message }) => (
            <SettingsError key={`${file}:${message}`} error={`Theme file ${file}: ${message}`} />
          ))}
        </div>
      )}
      <div role="group" aria-label="Appearance" className={styles.themeLists}>
        {levels.map(({ level, label, listed, shown, chosen }) => (
          <div key={level} className={styles.themeLevel}>
            <Text variant="body-emphasis-sm" tone="secondary" as="h3">
              {label}
            </Text>
            <RadioGroup aria-label={label} className={styles.themeList}>
              {listed.map((t) => (
                <InputControlItem
                  key={t.id}
                  label={t.label}
                  // The whole name on hover, where a narrow list cuts it short.
                  title={t.label}
                  state={t.id === shown ? 'selected' : 'enabled'}
                  disabled={disabled}
                  // Against the stored choice, not what is shown: picking the shown default replaces a hidden choice.
                  onToggle={() => t.id !== chosen && pick(level, t.id)}
                  className={styles.themeRow}
                />
              ))}
            </RadioGroup>
          </div>
        ))}
        {timestamps && <InputControlItem {...timestamps} className={styles.themeRow} disabled={disabled} />}
      </div>
      <AppearancePreview />
    </div>
  )
}
