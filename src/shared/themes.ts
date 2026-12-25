import { isColorValue, LOADS } from './colorValue'
import { errorMessage } from './errors'
import { isRecord } from './guards'
import { TEXT_VAR_NAMES } from './textTheme'

/**
 * The theme framework's data, shared by main (which reads theme files and paints the window) and the renderer
 * (which applies themes). A theme is data only, the same shape built in or read from a file; no code runs from it.
 */
export const THEME_LEVELS = ['color', 'text', 'icon', 'conversation', 'timestamps'] as const
export type ThemeLevel = (typeof THEME_LEVELS)[number]
export type ThemeKind = 'light' | 'dark'

/** One theme for one level. color/text: data maps CSS custom properties to values; icon: the icon map. */
export interface ThemeDef<D = unknown> {
  id: string
  label: string
  level: ThemeLevel
  kind?: ThemeKind
  data: D
}

/** The chosen theme id per level. */
export type Appearance = Record<ThemeLevel, string>

/** The one settings row holding the Appearance, as JSON. Levels it does not name use their default. */
export const APPEARANCE_KEY = 'appearance'

const isLevel = (v: unknown): v is ThemeLevel => THEME_LEVELS.includes(v as ThemeLevel)

/** The stored row: the levels it names. Unset names none; a row that is not a JSON object throws, so it is shown. */
export function parseAppearance(raw: string | null): Partial<Appearance> {
  if (raw === null) return {}
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) throw new Error('Appearance is not an object')
  return Object.fromEntries(Object.entries(parsed).filter(([level, id]) => isLevel(level) && typeof id === 'string' && id))
}

/** Theme files: `*.json` in Orbit's themes folder, each one ThemeDef or an array of them. */
export interface ThemeFileError {
  file: string
  message: string
  /** The levels the file's themes name, so a view of one level lists only its own; none (unknown) lists it only beside every level. */
  levels: ThemeLevel[]
}
export interface ThemeFiles {
  themes: { file: string; def: ThemeDef }[]
  errors: ThemeFileError[]
}

export const THEME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * Levels that own a fixed set of variables. A text theme colors only the thread viewer, so any other variable (an
 * app token, the design system's --text-color) would restyle the whole window.
 */
const LEVEL_VARS: Partial<Record<ThemeLevel, ReadonlySet<string>>> = { text: TEXT_VAR_NAMES }

/** Checks one theme from a file: the ThemeDef shape, and data that is a map of strings (CSS custom properties for color and text). */
export function checkThemeDef(value: unknown): ThemeDef {
  if (!isRecord(value)) throw new Error('a theme is not an object')
  const { id, label, level, kind, data } = value
  if (typeof id !== 'string' || !THEME_ID.test(id)) throw new Error(`id ${JSON.stringify(id)} is not lowercase letters, digits and dashes`)
  if (typeof label !== 'string' || !label.trim()) throw new Error(`theme "${id}" has no label`)
  if (!isLevel(level)) throw new Error(`theme "${id}" has unknown level ${JSON.stringify(level)} (color, text or icon)`)
  // Conversation styles select built-in layouts. Theme files supply colors, text and icons only.
  if (level === 'conversation' || level === 'timestamps') throw new Error('conversation styles are built in')
  if (kind !== undefined && kind !== 'light' && kind !== 'dark') throw new Error(`theme "${id}" kind must be light or dark`)
  // The native chrome follows a color theme's kind, so a color theme must say which it is.
  if (level === 'color' && kind === undefined) throw new Error(`color theme "${id}" needs a kind, light or dark`)
  if (!isRecord(data)) throw new Error(`theme "${id}" data is not an object`)
  for (const [key, v] of Object.entries(data)) {
    if (typeof v !== 'string') throw new Error(`theme "${id}" data "${key}" is not a string`)
    if (level !== 'icon' && !key.startsWith('--')) throw new Error(`theme "${id}" data "${key}" is not a CSS custom property`)
    const allowed = LEVEL_VARS[level]
    if (allowed && !allowed.has(key)) throw new Error(`${level} theme "${id}" data "${key}" is not a ${level} theme variable`)
    // No theme value may fetch anything: one set on any level could be named by another's var() and load there.
    if (level !== 'icon' && LOADS.test(v)) {
      throw new Error(`${level} theme "${id}" data "${key}" can load a resource${level === 'color' ? '; a color theme sets colors only' : ''}`)
    }
    // A color theme sets colors only. Which tokens it may set comes from the app's stylesheets, which only the renderer
    // reads (the color level's check).
    if (level === 'color' && !isColorValue(v)) throw new Error(`color theme "${id}" data "${key}" value ${JSON.stringify(v)} is not a color`)
  }
  return { id, label: label.trim(), level, ...(kind ? { kind } : {}), data }
}

/** A theme file's entries, unchecked: one theme or an array of them. Throws when the file is not JSON. */
function themeEntries(text: string): unknown[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new Error(`not valid JSON (${errorMessage(err)})`)
  }
  return Array.isArray(parsed) ? parsed : [parsed]
}

/** A theme file's themes. Any defect rejects the whole file, with why. */
export function checkThemeFile(text: string): ThemeDef[] {
  const defs = themeEntries(text).map(checkThemeDef)
  if (defs.length === 0) throw new Error('holds no themes')
  return defs
}

/** The levels a theme file's themes name, read past any defect that rejects it; none when it is not JSON. */
export function themeFileLevels(text: string): ThemeLevel[] {
  let entries: unknown[]
  try {
    entries = themeEntries(text)
  } catch {
    return []
  }
  const named = entries.map((t) => (isRecord(t) ? t.level : undefined)).filter(isLevel)
  return THEME_LEVELS.filter((l) => named.includes(l))
}

/**
 * The window's ground as the renderer last drew it: light or dark (native scrollbars, menus and controls follow) and
 * the page background, painted before the page loads. Saved so the next launch opens on it.
 */
export interface WindowGround {
  kind: ThemeKind
  background: string
  customTheme?: { id: string; colors: Record<string, number> }
}
export const WINDOW_GROUND_KEY = 'window.ground'
/** The color theme a first run starts on: Orbit's own of the Mac's light or dark (ids of the built-in color themes). */
export const SYSTEM_COLOR: Record<ThemeKind, string> = { dark: 'default', light: 'light' }

/** Each kind's plain ground: Orbit's default dark, and light's white page. */
export const GROUNDS: Record<ThemeKind, WindowGround> = { dark: { kind: 'dark', background: '#181818' }, light: { kind: 'light', background: '#ffffff' } }
/** The color forms the window's background takes (Electron's setBackgroundColor): hex, rgb() or rgba(). */
export const GROUND_COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d.,\s%]+\))$/i

export function checkWindowGround(value: unknown): WindowGround {
  if (!isRecord(value) || (value.kind !== 'light' && value.kind !== 'dark') || typeof value.background !== 'string' || !GROUND_COLOR.test(value.background))
    throw new Error('Invalid window ground')
  const ground: WindowGround = { kind: value.kind, background: value.background }
  const custom = value.customTheme
  if (isRecord(custom) && typeof custom.id === 'string' && THEME_ID.test(custom.id) && isRecord(custom.colors)) {
    const colors: Record<string, number> = {}
    for (const key of Object.keys(MOBILE_TOKENS)) {
      const rgba = custom.colors[key]
      if (typeof rgba !== 'number' || !Number.isInteger(rgba) || rgba < 0 || rgba > 0xffffffff) return ground
      colors[key] = rgba
    }
    ground.customTheme = { id: custom.id, colors }
  }
  return ground
}

// Only these semantic colors cross to a phone. Built-ins are resolved at iPhone build
// time, file themes by the renderer after CSS variables and color functions resolve.
const MOBILE_TOKENS = {
  canvas: '--bg-base', surface: '--bg-elevation-1', primary: '--fg-primary', secondary: '--fg-secondary',
  accent: '--fg-accent-blue', warning: '--fg-system-warning', working: '--status-working',
  needsYou: '--status-needs-you', recent: '--status-recent', ready: '--status-ready',
  border: '--border-cards',
}

export function mobileColors(read: (name: string) => number[] | null): Record<string, number> | undefined {
  const colors: Record<string, number> = {}
  for (const [key, token] of Object.entries(MOBILE_TOKENS)) {
    const bytes = read(token)
    if (!bytes || bytes.length !== 4 || bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return
    colors[key] = bytes.reduce((value, byte) => value * 256 + byte, 0)
  }
  return colors
}
