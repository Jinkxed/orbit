import { DropdownSelect, type DropdownSelectProps, Text } from '@orbit/design-system'
import { useRef } from 'react'
import { APPEARANCE_KEY, type Appearance, type ThemeLevel } from '../shared/themes'
import type { OrbitBridge } from '../shared/types'
import { AppearancePreview } from './AppearancePreview'
import styles from './Settings.module.css'
import { SettingsError } from './HousekeepingPicker'
import { useSettingsChoice } from './state/useSettingsChoice'
import { chosenAppearance, isBuiltIn, type ThemeDef, type ThemeKind, useTheme, useThemeRegistry } from './theme/core'
import { readAppearance } from './theme/core/appearance'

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
 * A theme picker whose list opens with the chosen theme in its middle, not at its bottom edge, so the themes after
 * it are in view: picking one near the end of a long list, then the next, needs no scrolling.
 */
function ThemeSelect(props: DropdownSelectProps) {
  const root = useRef<HTMLDivElement>(null)
  const centerChosen = () =>
    // After the list's own scroll on open, which only brings the chosen row to the nearest edge.
    requestAnimationFrame(() => root.current?.querySelector('[role="listbox"] [aria-selected="true"]')?.scrollIntoView({ block: 'center' }))
  return (
    <div ref={root} className={styles.themeSelect}>
      <DropdownSelect
        {...props}
        onClick={(e) => {
          props.onClick?.(e)
          centerChosen()
        }}
        onKeyDown={(e) => {
          props.onKeyDown?.(e)
          // The arrow keys open it from the button.
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') centerChosen()
        }}
      />
    </div>
  )
}

/**
 * The Appearance section of Settings, built from the registered theme levels: one picker each, listing its built-in
 * and file themes, darks then lights. A pick is saved at once (keeping the other levels' choices) and the app
 * restyles when the setting changes; a failed write shows the choice as it still is, with why. Every rejected theme
 * file is listed by name.
 */
export function AppearanceSettings({ settings }: { settings: OrbitBridge['settings'] }) {
  const { levels, fileErrors } = useThemeRegistry()
  const { value, ready, write, error } = useSettingsChoice(settings, NONE, readAppearance)
  const ground = useTheme('color')?.kind
  if (levels.length === 0 && fileErrors.length === 0) return null
  const pick = (level: ThemeLevel, id: string) => {
    // Before the stored row has been read, build on what is applied, so the other levels' choices are kept.
    const next = { ...(ready ? value : chosenAppearance()), [level]: id }
    write(next, [[APPEARANCE_KEY, JSON.stringify(next)]])
  }
  return (
    <>
      <div role="group" aria-label="Appearance" className={styles.group}>
        {levels.map(({ level, label, defaultId, themes }) => {
          const listed = byKind(offered(level, themes, ground))
          // A stored id no theme has any more, or one for the other ground, shows as the default: how it is drawn.
          const chosen = value[level]
          const shown = chosen !== undefined && listed.some((t) => t.id === chosen) ? chosen : defaultId
          return (
            <div key={level} className={styles.row}>
              <Text variant="body-sm" tone="secondary">
                {label}
              </Text>
              <ThemeSelect
                name={label}
                options={listed.map((t) => ({ value: t.id, label: t.label }))}
                value={shown}
                // Against the stored choice, not what is shown: picking the shown default replaces a hidden choice.
                onValueChange={(next) => next !== chosen && pick(level, next)}
                size="xs"
                hierarchy="secondary"
              />
            </div>
          )
        })}
        {error && <SettingsError error={error} />}
        {fileErrors.map(({ file, message }) => (
          <SettingsError key={`${file}:${message}`} error={`Theme file ${file}: ${message}`} />
        ))}
      </div>
      <AppearancePreview />
    </>
  )
}
