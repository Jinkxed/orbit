import { useEffect } from 'react'
import { errorMessage } from '../../../shared/errors'
import { APPEARANCE_KEY, type Appearance, GROUND_COLOR, GROUNDS, mobileColors, parseAppearance, type ThemeFiles, type ThemeKind } from '../../../shared/themes'
import type { OrbitBridge } from '../../../shared/types'
import { activeTheme, applyAppearance, chosenAppearance, colorBytes, isBuiltIn, registerFileThemes } from '.'
import type { WindowSettingKey } from '../../../shared/settingKeys'

type Bridge = Pick<OrbitBridge, 'settings' | 'themes' | 'onChange'>

export const readAppearance = async (settings: OrbitBridge['settings']) => parseAppearance(await settings.get(APPEARANCE_KEY))

/** The settings row an Appearance is stored as. */
export const appearanceRow = (appearance: Partial<Appearance>): [WindowSettingKey, string] => [APPEARANCE_KEY, JSON.stringify(appearance)]

/**
 * The page background in a form the window takes: computed colors stay in their own space (oklch(), lab(),
 * color(srgb ...)), so those are read back as sRGB pixels from a canvas. Transparent or unreadable: the plain ground.
 */
function groundColor(computed: string, kind: ThemeKind): string {
  let color = computed
  if (!color) return GROUNDS[kind].background
  if (!GROUND_COLOR.test(color)) {
    const bytes = colorBytes(computed)
    if (!bytes) return GROUNDS[kind].background
    const [r, g, b, a] = bytes
    color = `rgba(${r}, ${g}, ${b}, ${a / 255})`
  }
  const alpha = /^rgba\([^)]*,\s*([\d.]+)\)$/.exec(color)
  return alpha && Number(alpha[1]) === 0 ? GROUNDS[kind].background : color
}

let lastGround = ''
/**
 * Tells main the ground as drawn now (the color theme's light or dark, the page background), when it changed: the
 * native chrome follows it and the next launch's window opens on it.
 */
function reportGround(bridge: Bridge): void {
  const theme = activeTheme('color')
  const kind = theme?.kind ?? 'dark'
  const style = getComputedStyle(document.body)
  const colors = theme && !isBuiltIn(theme) ? mobileColors(name => {
    const value = style.getPropertyValue(name).trim()
    if (!value) return null
    // colorBytes treats fully transparent pixels as absent for window backgrounds.
    // A file theme can deliberately make a border (or another token) transparent.
    return colorBytes(value) ?? (globalThis.CSS?.supports?.('color', value) ? [0, 0, 0, 0] : null)
  }) : undefined
  const ground = {
    kind, background: groundColor(style.backgroundColor, kind),
    ...(theme && colors ? { customTheme: { id: theme.id, colors } } : {}),
  }
  const key = JSON.stringify(ground)
  if (key === lastGround) return
  lastGround = key
  bridge.themes.setGround(ground).catch((err: unknown) => {
    // Not saved: the next apply tries again.
    if (lastGround === key) lastGround = ''
    console.warn(`[themes] window ground not saved: ${errorMessage(err)}`)
  })
}

/** Theme files from main. A folder that cannot be read is listed like a bad file. */
const listFiles = (bridge: Bridge): Promise<ThemeFiles> =>
  bridge.themes.list().catch((err: unknown) => ({ themes: [], errors: [{ file: 'themes folder', message: errorMessage(err), levels: [] }] }))

/** The stored Appearance; a row that cannot be read keeps what is chosen now, and the Appearance section says why. */
const readChosen = (bridge: Bridge) =>
  readAppearance(bridge.settings).catch((err: unknown) => {
    console.warn(`[themes] appearance setting unreadable: ${errorMessage(err)}`)
    return chosenAppearance()
  })

const apply = (bridge: Bridge, appearance: ReturnType<typeof chosenAppearance>) => {
  applyAppearance(appearance)
  reportGround(bridge)
}

const loaded = new WeakSet<Bridge>()
/** Theme files and the Appearance, read together, then applied once: what boot awaits before the first paint. */
export async function loadThemes(bridge: Bridge): Promise<void> {
  loaded.add(bridge)
  const [files, appearance] = await Promise.all([listFiles(bridge), readChosen(bridge)])
  registerFileThemes(files)
  apply(bridge, appearance)
}

/**
 * Keeps themes live: loaded on mount unless boot already did, the Appearance applied again whenever the setting
 * changes (this window's picker or anywhere else), the theme files read again whenever a file changes.
 */
export function useAppliedThemes(bridge: Bridge): void {
  useEffect(() => {
    if (!loaded.has(bridge)) void loadThemes(bridge)
    return bridge.onChange((e) => {
      if (e.kind === 'settings' && e.key === APPEARANCE_KEY) void readChosen(bridge).then((appearance) => apply(bridge, appearance))
      if (e.kind === 'themes')
        void listFiles(bridge).then((files) => {
          registerFileThemes(files)
          apply(bridge, chosenAppearance())
        })
    })
  }, [bridge])
}
