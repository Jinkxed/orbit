import type { ThemeLevel } from '../shared/themes'
import type { OrbitBridge } from '../shared/types'
import { chosenAppearance, isBuiltIn, type ThemeDef, type ThemeKind, useTheme, useThemeRegistry } from './theme/core'
import { useThemeWrite } from './theme/core/appearance'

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

/** Both pickers follow the live registry, including changes made by the other picker while open. */
export function useAppearanceChoices(settings: OrbitBridge['settings'], only?: ThemeLevel, onSaving?: (saving: boolean) => void) {
  const registry = useThemeRegistry()
  const { pick, pending, error } = useThemeWrite(settings, onSaving)
  const ground = useTheme('color')?.kind
  const current = chosenAppearance()
  const levels = registry.levels.filter(l => !only || l.level === only).map(({ level, label, defaultId, themes }) => {
    const listed = byKind(offered(level, themes, ground))
    const chosen = pending[level]?.id ?? current[level]
    const shown = chosen && listed.some(t => t.id === chosen) ? chosen : defaultId
    return { level, label, listed, chosen, shown }
  })
  const fileErrors = only ? registry.fileErrors.filter(e => e.levels.includes(only)) : registry.fileErrors
  const time = levels.find(l => l.level === 'timestamps')
  const timestamps = time && {
    label: time.label,
    variant: 'checkbox',
    state: time.shown === 'on' ? 'selected' : 'enabled',
    onToggle: () => pick('timestamps', time.shown === 'on' ? 'off' : 'on'),
  } as const
  return { levels: levels.filter(l => l !== time), timestamps, fileErrors, pick, error }
}
