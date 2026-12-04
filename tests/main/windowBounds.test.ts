// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ screen: { getAllDisplays: () => [] } }))

const { keepPlace, reachable, savedPlace, savePlace, WINDOW_PLACE_KEY } = await import('../../src/main/windowBounds')
const { openDb } = await import('../../src/main/store/db')
const { dbPath } = await import('../../src/main/paths')
const { getSetting, setSetting } = await import('../../src/main/store/settings')

/** A window that reports the state the test gives it, and emits BrowserWindow's events on demand. */
class FakeWindow extends EventEmitter {
  bounds = { x: 100, y: 80, width: 1400, height: 900 }
  maximized = false
  fullScreen = false
  destroyed = false
  getNormalBounds = () => ({ ...this.bounds })
  isMaximized = () => this.maximized
  isFullScreen = () => this.fullScreen
  isDestroyed = () => this.destroyed
}
const asWindow = (w: FakeWindow) => w as unknown as Parameters<typeof savePlace>[1]

/** One 1512x949 laptop screen below a 25 px menu bar, and a 2560x1415 monitor to its right. */
const laptop = { x: 0, y: 25, width: 1512, height: 949 }
const monitor = { x: 1512, y: 25, width: 2560, height: 1415 }

let root: string
let db: DatabaseSync
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-window-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

describe('savedPlace', () => {
  it('has no place before any was saved', () => {
    expect(savedPlace(db, [laptop])).toBeNull()
  })

  it('gives back the size, position and state the window was saved with', () => {
    const win = new FakeWindow()
    win.bounds = { x: 1700, y: 200, width: 1800, height: 1100 }
    win.maximized = true
    savePlace(db, asWindow(win))
    expect(savedPlace(db, [laptop, monitor])).toEqual({ bounds: { x: 1700, y: 200, width: 1800, height: 1100 }, maximized: true, fullScreen: false })
  })

  it('keeps full screen, and never maximizes a window it restores to full screen', () => {
    const win = new FakeWindow()
    win.fullScreen = true
    win.maximized = true
    savePlace(db, asWindow(win))
    expect(savedPlace(db, [laptop])).toMatchObject({ fullScreen: true, maximized: false })
  })

  it('drops bounds on a monitor no longer connected, keeping maximized, and says why', () => {
    const win = new FakeWindow()
    win.bounds = { x: 1700, y: 200, width: 1800, height: 1100 }
    win.maximized = true
    savePlace(db, asWindow(win))
    expect(savedPlace(db, [laptop])).toEqual({ bounds: null, maximized: true, fullScreen: false })
    expect(vi.mocked(console.warn).mock.calls[0]?.[0]).toMatch(/on no connected display/)
  })

  it('drops an unreadable place and says why', () => {
    setSetting(db, WINDOW_PLACE_KEY, '{ "bounds": ')
    expect(savedPlace(db, [laptop])).toBeNull()
    setSetting(db, WINDOW_PLACE_KEY, JSON.stringify({ bounds: { x: 0, y: 0, width: 0, height: 800 } }))
    expect(savedPlace(db, [laptop])).toBeNull()
    setSetting(db, WINDOW_PLACE_KEY, JSON.stringify({ bounds: { x: 'a', y: 0, width: 100, height: 800 } }))
    expect(savedPlace(db, [laptop])).toBeNull()
    expect(console.warn).toHaveBeenCalledTimes(3)
    expect(vi.mocked(console.warn).mock.calls[0]?.[0]).toMatch(/saved window place unreadable/)
  })
})

describe('reachable', () => {
  it('needs the title bar on a display, at least 100 px of it', () => {
    expect(reachable({ x: 100, y: 80, width: 1200, height: 800 }, [laptop])).toBe(true)
    // Mostly off the right edge, 100 px of the bar still on screen.
    expect(reachable({ x: 1412, y: 80, width: 1200, height: 800 }, [laptop])).toBe(true)
    expect(reachable({ x: 1413, y: 80, width: 1200, height: 800 }, [laptop])).toBe(false)
    // The title bar under the menu bar, or below the bottom of the screen.
    expect(reachable({ x: 100, y: 0, width: 1200, height: 800 }, [laptop])).toBe(false)
    expect(reachable({ x: 100, y: 960, width: 1200, height: 800 }, [laptop])).toBe(false)
    // Spanning two displays.
    expect(reachable({ x: 1000, y: 80, width: 1200, height: 800 }, [laptop, monitor])).toBe(true)
    expect(reachable({ x: 100, y: 80, width: 1200, height: 800 }, [])).toBe(false)
    // A narrow bar straddling two side-by-side displays, 60 px on each.
    expect(reachable({ x: 1452, y: 80, width: 120, height: 800 }, [laptop, monitor])).toBe(true)
    expect(reachable({ x: 1452, y: 80, width: 120, height: 800 }, [laptop])).toBe(false)
  })
})

describe('keepPlace', () => {
  it('saves a burst of moves and resizes 500 ms after its first event, with the state then', () => {
    vi.useFakeTimers()
    const win = new FakeWindow()
    keepPlace(db, asWindow(win))
    win.bounds = { x: 10, y: 40, width: 1000, height: 700 }
    win.emit('move')
    win.bounds = { x: 20, y: 50, width: 1100, height: 750 }
    win.emit('resize')
    expect(getSetting(db, WINDOW_PLACE_KEY)).toBeNull()
    vi.advanceTimersByTime(500)
    expect(savedPlace(db, [laptop])?.bounds).toEqual({ x: 20, y: 50, width: 1100, height: 750 })
    win.maximized = true
    win.emit('maximize')
    vi.advanceTimersByTime(500)
    expect(savedPlace(db, [laptop])?.maximized).toBe(true)
  })

  it('saves at once as the window closes', () => {
    const win = new FakeWindow()
    keepPlace(db, asWindow(win))
    win.bounds = { x: 300, y: 100, width: 900, height: 600 }
    win.emit('close')
    expect(savedPlace(db, [laptop])?.bounds).toEqual({ x: 300, y: 100, width: 900, height: 600 })
  })

  it('saves nothing once the window is destroyed', () => {
    vi.useFakeTimers()
    const win = new FakeWindow()
    keepPlace(db, asWindow(win))
    win.emit('move')
    win.destroyed = true
    win.getNormalBounds = () => {
      throw new Error('Object has been destroyed')
    }
    vi.advanceTimersByTime(500)
    expect(getSetting(db, WINDOW_PLACE_KEY)).toBeNull()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('logs a save that fails instead of throwing from the window event', () => {
    const win = new FakeWindow()
    keepPlace(db, asWindow(win))
    db.close()
    expect(() => win.emit('close')).not.toThrow()
    expect(vi.mocked(console.warn).mock.calls[0]?.[0]).toMatch(/could not save the window's place/)
    db = openDb(dbPath())
  })
})
