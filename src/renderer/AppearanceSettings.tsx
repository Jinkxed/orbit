import { InputControlItem, RadioGroup, Text } from '@orbit/design-system'
import { useEffect } from 'react'
import type { Appearance, ThemeLevel } from '../shared/themes'
import type { OrbitBridge } from '../shared/types'
import { AppearancePreview } from './AppearancePreview'
import styles from './Settings.module.css'
import { SettingsError } from './HousekeepingPicker'
import { useSettingsChoice } from './state/useSettingsChoice'
import { chosenAppearance, isBuiltIn, type ThemeDef, type ThemeKind, useTheme, useThemeRegistry } from './theme/core'
import { appearanceRow, readAppearance } from './theme/core/appearance'

const NONE: Partial<Appearance> = {}

/** A level's themes grouped dark then light, each group in its own order, so a theme file's joins its kind. */
const byKind = (themes: ThemeDef[]) => [...themes.filter((t) => t.kind !== 'light'), ...themes.filter((t) => t.kind === 'light')]

/**
 * The themes a level offers on the color theme's ground. A built-in text theme with a kind (an editor theme) draws its
 * own colors only on that ground and the level's default on the other, so under a dark color theme the light ones
 * would all look the same; they are listed only when they show. A theme file's is drawn as written on either ground,
 * so it is always offered, as is every color theme.
 */
const offered = (level: ThemeLevel, themes: ThemeDef[], ground: ThemeKind | undefined) =>
  level === 'color' || !ground ? themes : themes.filter((t) => !t.kind || t.kind === ground || !isBuiltIn(t))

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
  const registry = useThemeRegistry()
  const levels = only ? registry.levels.filter((l) => l.level === only) : registry.levels
  const fileErrors = only ? registry.fileErrors.filter((e) => e.levels.includes(only)) : registry.fileErrors
  const { value, ready, write, error, saving } = useSettingsChoice(settings, NONE, readAppearance)
  const ground = useTheme('color')?.kind
  useEffect(() => onSaving?.(saving), [onSaving, saving])
  if (levels.length === 0 && fileErrors.length === 0) return null
  const pick = (level: ThemeLevel, id: string) => {
    // Before the stored row has been read, build on what is applied, so the other levels' choices are kept.
    const next = { ...(ready ? value : chosenAppearance()), [level]: id }
    write(next, [appearanceRow(next)])
  }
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
        {levels.map(({ level, label, defaultId, themes }) => {
          const listed = byKind(offered(level, themes, ground))
          // A stored id no theme has any more, or one for the other ground, shows as the default: how it is drawn.
          const chosen = value[level]
          const shown = chosen !== undefined && listed.some((t) => t.id === chosen) ? chosen : defaultId
          return (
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
          )
        })}
      </div>
      <AppearancePreview />
    </div>
  )
}
