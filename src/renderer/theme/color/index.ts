import dsTokens from '@orbit/design-system/tokens.css?raw'
import themeCss from '../../theme.css?raw'
import { isColorValue } from '../../../shared/colorValue'
import { GROUNDS } from '../../../shared/themes'
import { applyVars, colorBytes, isBuiltIn, registerLevel, registerThemes, type ThemeDef } from '../core'
import { defaultColor } from './default'
import { EDITOR_DARK, EDITOR_LIGHT } from './editors'
import { declaredVars, light } from './light'
import { slate } from './slate'

/** A color theme: design-system token overrides (CSS custom properties) put on :root over theme.css. */
export type ColorTheme = ThemeDef<Record<string, string>>

/**
 * The built-in color themes, in the order the picker lists them, darks then lights: Orbit's own first in each, then
 * the editor themes (editors.ts). `default` is theme.css as it is.
 */
export const COLOR_THEMES: readonly ColorTheme[] = [defaultColor, slate, ...EDITOR_DARK, light, ...EDITOR_LIGHT]

/** Every token the app's stylesheets declare: the design system's, and theme.css's, which override them. */
export const DECLARED: Readonly<Record<string, string>> = { ...declaredVars(dsTokens), ...declaredVars(themeCss) }

const colorTokens = new Map<string, boolean>()

/**
 * Whether a declared token is a color: its value is one, and every token it names is one too (so a font stack or a
 * size behind a var() is not). A token naming one no stylesheet declares, or itself through others, is not.
 */
function isColorToken(name: string): boolean {
  const known = colorTokens.get(name)
  if (known !== undefined) return known
  const value = DECLARED[name]
  colorTokens.set(name, false) // until decided, so a token that names itself ends here
  const color = value !== undefined && isColorValue(value) && [...value.matchAll(/var\(\s*(--[\w-]+)/g)].every((m) => isColorToken(m[1]))
  colorTokens.set(name, color)
  return color
}

/**
 * The tokens a theme file may set: every color token the app's stylesheets declare, read from them so the list
 * follows them. Sizes, spacing, radii, fonts, motion and shadows are left out.
 */
export const COLOR_TOKENS: ReadonlySet<string> = new Set(Object.keys(DECLARED).filter(isColorToken))

/**
 * The color level: a theme's tokens go on :root, and the page's native controls and scrollbars take its light or
 * dark. A theme file for this level has the same shape (its kind is required).
 */
export function register(): void {
  registerThemes(COLOR_THEMES)
  registerLevel<Record<string, string>>({
    level: 'color',
    label: 'Color',
    defaultId: defaultColor.id,
    // Main checked each value is a color (checkThemeDef); the names need the stylesheets, so they are checked here.
    check: (def) => {
      const name = Object.keys(def.data).find((n) => !COLOR_TOKENS.has(n))
      if (name !== undefined) throw new Error(`color theme "${def.id}" data "${name}" is not a color token`)
    },
    apply: (def) => {
      applyVars('color', def.data)
      const root = document.documentElement
      const kind = def.kind ?? 'dark'
      root.style.colorScheme = kind
      // The ground other levels key off (the icon hues pick their steps by it).
      root.dataset.themeKind = kind
      // A theme that sets the footer's base keeps it; for any other, Orbit's own is cleared and worked out below.
      if ('--footer-base' in def.data) return
      root.style.removeProperty('--footer-base')
      if (isBuiltIn(def)) return

      // File themes can be translucent. The page paints its base four times over the window
      // (html, body, #root and .shell), each leaving the same fraction of the ground visible.
      const [r, g, b, alpha] = colorBytes(getComputedStyle(document.body).backgroundColor) ?? [0, 0, 0, 0]
      if (alpha < 255) {
        const visible = (100 * (1 - alpha / 255) ** 4).toFixed(2)
        root.style.setProperty('--footer-base', `color-mix(in srgb, ${GROUNDS[kind].background} ${visible}%, rgb(${r}, ${g}, ${b}))`)
      }
    },
  })
}
