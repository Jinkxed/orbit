import { useSyncExternalStore } from 'react'
import { errorMessage } from '../../../shared/errors'
import { type Appearance, THEME_LEVELS, type ThemeDef, type ThemeFileError, type ThemeFiles, type ThemeLevel } from '../../../shared/themes'
import type { ThemeLevelSpec } from './types'

export type { Appearance, ThemeDef, ThemeFileError, ThemeFiles, ThemeKind, ThemeLevel, ThemeLevelSpec } from './types'

/**
 * The theme framework: one registry for every level. Levels register how they apply; themes, built in or from
 * files, register as data; one Appearance picks a theme per level. React reads it through useTheme and
 * useThemeRegistry.
 */
const levels = new Map<ThemeLevel, ThemeLevelSpec>()
const builtIn = new Map<string, ThemeDef>()
let fromFiles = new Map<string, { file: string; def: ThemeDef }>()
let fileErrors: ThemeFileError[] = []
let chosen: Partial<Appearance> = {}
const active = new Map<ThemeLevel, ThemeDef>()

const keyOf = (level: ThemeLevel, id: string) => `${level}:${id}`
let version = 0
export function themeUpdates() {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify: () => listeners.forEach(listener => listener()),
  }
}

const registry = themeUpdates()
const updates = new Map(THEME_LEVELS.map(level => [level, themeUpdates()]))
const notify = () => {
  version++
  registry.notify()
}

/** Notify consumers of just one level. A conversation change leaves file icons and terminals alone. */
export const onThemeChange = (level: ThemeLevel, listener: () => void) => updates.get(level)!.subscribe(listener)

let pixel: CanvasRenderingContext2D | null | undefined
/**
 * A computed CSS color (any syntax the page draws: color(), color-mix() results) as RGBA bytes, drawn on a one-pixel
 * canvas and read back; null where the page cannot draw, and for a color it cannot parse or one fully transparent. The
 * fill is reset first, so a color the canvas ignores never reads as the one drawn before it.
 */
export function colorBytes(computed: string): [number, number, number, number] | null {
  pixel ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!pixel) return null
  pixel.clearRect(0, 0, 1, 1)
  pixel.fillStyle = 'rgba(0, 0, 0, 0)'
  pixel.fillStyle = computed
  pixel.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0, a = 0] = pixel.getImageData(0, 0, 1, 1).data
  return a === 0 ? null : [r, g, b, a]
}

/** Registers (or re-registers) how a level applies. Its default theme must be registered too. */
export function registerLevel<D>(spec: ThemeLevelSpec<D>): void {
  levels.set(spec.level, spec as ThemeLevelSpec)
  notify()
}

/** Removes a level: it stops applying and leaves the Appearance section. */
export function unregisterLevel(level: ThemeLevel): void {
  levels.delete(level)
  if (active.delete(level)) updates.get(level)!.notify()
  notify()
}

/** Registers built-in themes; one with the level and id of an earlier one replaces it. */
export function registerThemes(defs: readonly ThemeDef[]): void {
  for (const def of defs) builtIn.set(keyOf(def.level, def.id), def)
  notify()
}

/**
 * Replaces every file theme with what main read now. A file is rejected whole, and listed with why, when one of its
 * themes breaks its level's rule (ThemeLevelSpec.check), as main rejects a file with any defect. A file's theme is
 * rejected, and listed with its file, when its id is a built-in's or an earlier file's of the same level. The chosen
 * themes are not applied again here.
 */
export function registerFileThemes(files: ThemeFiles): void {
  fromFiles = new Map()
  fileErrors = [...files.errors]
  const rejected = new Set<string>()
  for (const { file, def } of files.themes) {
    if (rejected.has(file)) continue
    try {
      levels.get(def.level)?.check?.(def)
    } catch (err) {
      const message = errorMessage(err)
      console.warn(`[themes] ${file} rejected: ${message}`)
      rejected.add(file)
      const named = THEME_LEVELS.filter((level) => files.themes.some((t) => t.file === file && t.def.level === level))
      fileErrors.push({ file, message, levels: named })
    }
  }
  for (const { file, def } of files.themes) {
    if (rejected.has(file)) continue
    const key = keyOf(def.level, def.id)
    if (builtIn.has(key)) fileErrors.push({ file, message: `"${def.id}" is a built-in ${def.level} theme; pick another id`, levels: [def.level] })
    else if (fromFiles.has(key)) fileErrors.push({ file, message: `"${def.id}" is already a ${def.level} theme in ${fromFiles.get(key)!.file}`, levels: [def.level] })
    else fromFiles.set(key, { file, def })
  }
  notify()
}

/** The Appearance last applied: what a theme files reload applies again, so an edited theme in use restyles. */
export const chosenAppearance = (): Partial<Appearance> => chosen

/** The themes a level offers: built in first, in registration order, then the files'. */
export function themesFor(level: ThemeLevel): ThemeDef[] {
  const all = [...builtIn.values(), ...[...fromFiles.values()].map((f) => f.def)]
  return all.filter((d) => d.level === level)
}

/** Whether a theme is built in (registered by its level), not read from a theme file. */
export const isBuiltIn = (def: ThemeDef): boolean => builtIn.get(keyOf(def.level, def.id)) === def

export const findTheme = (level: ThemeLevel, id: string): ThemeDef | undefined =>
  builtIn.get(keyOf(level, id)) ?? fromFiles.get(keyOf(level, id))?.def

/** The theme a level would draw for an id: that theme, or the level's default when the id is unknown (logged). */
export function resolveTheme(level: ThemeLevel, id: string | undefined): ThemeDef {
  const spec = levels.get(level)
  if (!spec) throw new Error(`Theme level ${level} is not registered`)
  const found = id === undefined ? undefined : findTheme(level, id)
  if (id !== undefined && !found) console.warn(`[themes] no ${level} theme "${id}"; drawing the default "${spec.defaultId}"`)
  const def = found ?? findTheme(level, spec.defaultId)
  if (!def) throw new Error(`The default ${level} theme "${spec.defaultId}" is not registered`)
  return def
}

/** Applies the chosen theme at every registered level; levels the Appearance does not name draw their default. */
export function applyAppearance(appearance: Partial<Appearance>, changesOnly = false): void {
  const changed: ThemeLevel[] = []
  chosen = appearance
  for (const level of THEME_LEVELS) {
    const spec = levels.get(level)
    if (!spec) continue
    // One level that cannot apply (its default missing, its apply throwing) is logged and leaves the others drawn.
    try {
      const def = resolveTheme(level, appearance[level])
      const previous = active.get(level)
      if (changesOnly && previous === def) continue
      spec.apply(def)
      if (previous !== def) changed.push(level)
      active.set(level, def)
    } catch (err) {
      console.error(`[themes] ${level} theme not applied:`, err)
    }
  }
  for (const level of changed) updates.get(level)!.notify()
  notify()
}

/** The theme a level is drawing now; undefined before the first applyAppearance or for an unregistered level. */
export const activeTheme = (level: ThemeLevel): ThemeDef | undefined => active.get(level)

/** React: the theme a level is drawing, re-rendering when it changes. */
export function useTheme<D = unknown>(level: ThemeLevel): ThemeDef<D> | undefined {
  return useSyncExternalStore(updates.get(level)!.subscribe, () => active.get(level)) as ThemeDef<D> | undefined
}

/** React: the registered levels (in level order) with their themes, and the rejected theme files. */
export function useThemeRegistry() {
  useSyncExternalStore(registry.subscribe, () => version)
  return {
    levels: THEME_LEVELS.flatMap((level) => {
      const spec = levels.get(level)
      return spec ? [{ ...spec, themes: themesFor(level) }] : []
    }),
    fileErrors,
  }
}

/** Each scope's custom properties as last written, so a switch removes only that scope's old ones. */
const written = new Map<string, string[]>()

/**
 * Writes a set of CSS custom properties on :root as inline properties, replacing what `scope` wrote before and
 * leaving other scopes alone. color and text themes apply through it.
 */
export function applyVars(scope: string, vars: Record<string, string>, root: HTMLElement = document.documentElement): void {
  for (const name of written.get(scope) ?? []) root.style.removeProperty(name)
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value)
  written.set(scope, Object.keys(vars))
}
