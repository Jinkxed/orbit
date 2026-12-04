import type { DatabaseSync } from 'node:sqlite'
import { type BrowserWindow, type Rectangle, screen } from 'electron'
import { errorMessage } from '../shared/errors'
import { isRecord } from '../shared/guards'
import { getSetting, setSetting } from './store/settings'
import { throttle } from './throttle'

/**
 * Where the window was last: its normal (unmaximized, windowed) bounds, null when they are on no display now (the
 * window opens at the default size), and whether it was maximized or full screen. Full screen wins over maximized.
 */
interface WindowPlace {
  bounds: Rectangle | null
  maximized: boolean
  fullScreen: boolean
}

export const WINDOW_PLACE_KEY = 'window.place'
/** The size of a window with no saved place, or one whose place is on no display now. */
export const DEFAULT_SIZE = { width: 1280, height: 820 } as const
/** How much of the window's top edge (its title bar) must show on a display for the saved place to be used. */
const GRAB_WIDTH = 100
const GRAB_HEIGHT = 40
/** A burst of moves and resizes is saved this long after its first event, then again for any event after that. */
const SAVE_BURST_MS = 500

function checkPlace(value: unknown): WindowPlace & { bounds: Rectangle } {
  if (!isRecord(value)) throw new Error('not an object')
  const b = value['bounds']
  const whole = (n: unknown): n is number => Number.isInteger(n)
  if (!isRecord(b) || !whole(b['x']) || !whole(b['y']) || !whole(b['width']) || !whole(b['height']) || b['width'] <= 0 || b['height'] <= 0) {
    throw new Error('bounds are not a positive whole rectangle')
  }
  // macOS can report a full screen window as zoomed too; maximizing it while it goes full screen fights the transition.
  const fullScreen = value['fullScreen'] === true
  return { bounds: { x: b['x'], y: b['y'], width: b['width'], height: b['height'] }, maximized: !fullScreen && value['maximized'] === true, fullScreen }
}

/**
 * Whether enough of the window's title bar lies on the displays' work areas for Chad to grab it: its whole height, and
 * 100 px of its width across them (a bar can straddle two displays side by side).
 */
export function reachable(bounds: Rectangle, workAreas: Rectangle[]): boolean {
  const bar = { x: bounds.x, y: bounds.y, width: bounds.width, height: Math.min(GRAB_HEIGHT, bounds.height) }
  let shown = 0
  for (const area of workAreas) {
    const h = Math.min(bar.y + bar.height, area.y + area.height) - Math.max(bar.y, area.y)
    if (h >= bar.height) shown += Math.max(0, Math.min(bar.x + bar.width, area.x + area.width) - Math.max(bar.x, area.x))
  }
  return shown >= Math.min(GRAB_WIDTH, bar.width)
}

/**
 * The place the window was last in; null before any was saved, or when the saved one is unreadable (logged). Bounds on
 * no connected display now (a monitor since unplugged) are dropped, logged, and the window opens at the default size,
 * still maximized or full screen if it was.
 */
export function savedPlace(db: DatabaseSync, areas: Rectangle[] = workAreas()): WindowPlace | null {
  const raw = getSetting(db, WINDOW_PLACE_KEY)
  if (raw === null) return null
  let place: ReturnType<typeof checkPlace>
  try {
    place = checkPlace(JSON.parse(raw))
  } catch (err) {
    console.warn(`[window] saved window place unreadable, opening at the default size: ${errorMessage(err)}`)
    return null
  }
  if (reachable(place.bounds, areas)) return place
  console.warn('[window] saved window position is on no connected display, opening at the default size')
  return { ...place, bounds: null }
}

/** Records where `win` is now; nothing for a window already destroyed. A failed save is logged, never thrown. */
export function savePlace(db: DatabaseSync, win: BrowserWindow): void {
  if (win.isDestroyed()) return
  try {
    const place: WindowPlace = { bounds: win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: win.isFullScreen() }
    setSetting(db, WINDOW_PLACE_KEY, JSON.stringify(place))
  } catch (err) {
    console.warn(`[window] could not save the window's place: ${errorMessage(err)}`)
  }
}

/** The work areas of the displays connected now. */
function workAreas(): Rectangle[] {
  return screen.getAllDisplays().map((d) => d.workArea)
}

/**
 * Keeps `win`'s place saved as it moves, resizes, maximizes or goes full screen (once per burst), and as it closes.
 * A quit destroys the window without closing it (see ./quitTeardown), so that path saves first with savePlace.
 */
export function keepPlace(db: DatabaseSync, win: BrowserWindow): void {
  const save = (): void => savePlace(db, win)
  const soon = throttle(save, SAVE_BURST_MS)
  win.on('move', soon)
  win.on('resize', soon)
  win.on('maximize', soon)
  win.on('unmaximize', soon)
  win.on('enter-full-screen', soon)
  win.on('leave-full-screen', soon)
  win.on('close', save)
}
