import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { readFailed, saveFailed } from '../../state/useSettingsChoice'
import { errorMessage } from '../../../shared/errors'
import { APPEARANCE_KEY, type Appearance, type ThemeLevel, GROUND_COLOR, GROUNDS, mobileColors, parseAppearance, type ThemeFiles, type ThemeKind } from '../../../shared/themes'
import type { OrbitBridge } from '../../../shared/types'
import { activeTheme, applyAppearance, chosenAppearance, colorBytes, isBuiltIn, registerFileThemes, themeUpdates } from '.'

type Bridge = Pick<OrbitBridge, 'settings' | 'themes' | 'onChange'>

const readErrors = new WeakMap<Bridge['settings'], string>()

// A deliberate pick can replace malformed JSON. A failed settings read must never overwrite saved choices.
async function readAppearance(settings: Bridge['settings'], repair = false) {
  const raw = await settings.get(APPEARANCE_KEY)
  try {
    return parseAppearance(raw)
  } catch (err) {
    if (repair) return chosenAppearance()
    throw err
  }
}

// Settings and the Appearance menu share one settings row. Serialize their edits per bridge and merge at write
// time, even if an earlier setting change has not been delivered to the renderer yet.
type Pending = Partial<Record<ThemeLevel, { id: string }>>
function writeQueue() {
  return {
    ...themeUpdates(),
    tail: Promise.resolve(),
    refresh: Promise.resolve(),
    writing: undefined as Partial<Appearance> | undefined,
    pending: {} as Pending,
  }
}
const writes = new WeakMap<Bridge['settings'], ReturnType<typeof writeQueue>>()

function queueFor(settings: Bridge['settings']) {
  const existing = writes.get(settings)
  if (existing) return existing
  const queue = writeQueue()
  writes.set(settings, queue)
  return queue
}

export function useThemeWrite(settings: Bridge['settings'], onSaving?: (saving: boolean) => void) {
  const queue = queueFor(settings)
  const pending = useSyncExternalStore(queue.subscribe, () => queue.pending)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef<Promise<void>>()
  const saving = Object.keys(pending).length > 0
  useEffect(() => onSaving?.(saving), [onSaving, saving])

  const pick = (level: ThemeLevel, id: string) => {
    setError(null)
    // Reflect the newest pick in all controls immediately, including a quick switch back to the original.
    const choice = { id }
    queue.pending = { ...queue.pending, [level]: choice }
    queue.notify()
    const write = queue.tail.then(async () => {
      const row = await readAppearance(settings, true)
      queue.writing = { ...row, [level]: id }
      try {
        await settings.set(APPEARANCE_KEY, JSON.stringify(queue.writing))
      } finally {
        queue.writing = undefined
      }
    })
    latest.current = write
    queue.tail = write.catch((err: unknown) => {
      if (latest.current === write) setError(saveFailed(err))
    })
    // Keep the choice visible through the broadcast read, without holding up the next save.
    void write.then(() => queue.refresh, () => {}).finally(() => {
      if (queue.pending[level] !== choice) return
      queue.pending = { ...queue.pending }
      delete queue.pending[level]
      queue.notify()
    })
  }
  return { pick, pending, error: error ?? readErrors.get(settings) }
}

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

/** Main broadcasts a committed change before acknowledging the write. If its read fails, the picker
 * already knows the saved row. For changes from elsewhere, keep the last applied appearance. */
async function readChosen({ settings }: Bridge, saved?: Partial<Appearance>) {
  try {
    return { row: await readAppearance(settings), error: null }
  } catch (err) {
    return { row: saved ?? chosenAppearance(), error: readFailed(err) }
  }
}

const apply = (bridge: Bridge, { row, error }: { row: Partial<Appearance>; error?: string | null }, changesOnly = false) => {
  if (error) {
    readErrors.set(bridge.settings, error)
    console.warn(`[themes] appearance setting unreadable: ${error}`)
  } else if (error === null) readErrors.delete(bridge.settings)
  const previous = activeTheme('color')
  applyAppearance(row, changesOnly)
  if (!changesOnly || !lastGround || previous !== activeTheme('color')) reportGround(bridge)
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
      if (e.kind === 'settings' && e.key === APPEARANCE_KEY) {
        const queue = queueFor(bridge.settings)
        const refresh = readChosen(bridge, queue.writing).then(appearance => {
          if (queue.refresh === refresh) apply(bridge, appearance, true)
        })
        queue.refresh = refresh
      }
      if (e.kind === 'themes')
        void listFiles(bridge).then((files) => {
          registerFileThemes(files)
          apply(bridge, { row: chosenAppearance() })
        })
    })
  }, [bridge])
}
