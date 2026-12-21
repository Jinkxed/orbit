// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { guardWebContents, isOrbitPage, onAppReload, setOrbitPage } from '../../src/main/navigation'
import { OLD_FILE_PAGE, ORBIT_PAGE } from './orbitEvent'

function fakeContents() {
  let openHandler: ((d: { url: string }) => { action: string }) | null = null
  const navListeners: ((e: { preventDefault(): void }, url: string) => void)[] = []
  const webviewListeners: ((e: { preventDefault(): void }, url: string) => void)[] = []
  return {
    setWindowOpenHandler: (h: (d: { url: string }) => { action: string }) => {
      openHandler = h
    },
    on: (event: string, cb: (e: { preventDefault(): void }, url: string) => void) => {
      if (event === 'will-navigate') navListeners.push(cb)
      if (event === 'will-attach-webview') webviewListeners.push(cb)
    },
    attachWebview: () => {
      const e = { preventDefault: vi.fn() }
      for (const cb of webviewListeners) cb(e, '')
      return e.preventDefault.mock.calls.length > 0
    },
    open: (url: string) => openHandler!({ url }),
    navigate: (url: string) => {
      const e = { preventDefault: vi.fn() }
      for (const cb of navListeners) cb(e, url)
      return e.preventDefault.mock.calls.length > 0
    },
  }
}

describe('navigation guards', () => {
  it('guards any web contents against Orbit’s page: no window, no webview, no navigating away', () => {
    const wc = fakeContents()
    guardWebContents(wc as never)
    expect(wc.open('https://example.com')).toEqual({ action: 'deny' })
    expect(wc.open('file:///etc/passwd')).toEqual({ action: 'deny' })
    expect(wc.attachWebview()).toBe(true)
    expect(wc.navigate('https://evil.example/phish')).toBe(true)
    expect(wc.navigate('file:///etc/passwd')).toBe(true)
    expect(wc.navigate(ORBIT_PAGE)).toBe(false)
    expect(wc.navigate(`${ORBIT_PAGE}#board`)).toBe(false)
  })

  it('knows Orbit’s page, with a hash or query, and nothing else', () => {
    expect(isOrbitPage(ORBIT_PAGE)).toBe(true)
    expect(isOrbitPage(`${ORBIT_PAGE}?tab=board#x`)).toBe(true)
    expect(isOrbitPage('file:///tmp/index.html')).toBe(false)
    expect(isOrbitPage('https://example.com/')).toBe(false)
    expect(isOrbitPage('')).toBe(false)
  })

  it('treats the dev server origin and path as Orbit’s page under a dev launch', () => {
    setOrbitPage('http://localhost:5173/')
    try {
      expect(isOrbitPage('http://localhost:5173/')).toBe(true)
      expect(isOrbitPage('http://localhost:5174/')).toBe(false)
      expect(isOrbitPage('not a url')).toBe(false)
      expect(isOrbitPage(ORBIT_PAGE)).toBe(false)
    } finally {
      setOrbitPage(ORBIT_PAGE)
    }
  })

  it('counts a reload of the app as a reload, and not a blocked navigation, an in-page one or a subframe', () => {
    const app = ORBIT_PAGE
    let listener: ((d: { url: string; isMainFrame: boolean; isSameDocument: boolean }) => void) | null = null
    const contents = { on: (event: string, cb: typeof listener) => event === 'did-start-navigation' && (listener = cb) }
    const reload = vi.fn()
    onAppReload(contents as never, reload)
    listener!({ url: 'file:///Users/example/Desktop/notes.txt', isMainFrame: true, isSameDocument: false })
    listener!({ url: 'https://example.com/', isMainFrame: true, isSameDocument: false })
    listener!({ url: `${app}#tasks`, isMainFrame: true, isSameDocument: true })
    listener!({ url: app, isMainFrame: false, isSameDocument: false })
    expect(reload).not.toHaveBeenCalled()
    listener!({ url: app, isMainFrame: true, isSameDocument: false })
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('Orbit’s page after the move to its own scheme', () => {
  it('never takes a file: URL as Orbit’s page', () => {
    expect(() => setOrbitPage(OLD_FILE_PAGE)).toThrow('never a file: URL')
    expect(isOrbitPage(OLD_FILE_PAGE)).toBe(false)
    expect(isOrbitPage(ORBIT_PAGE)).toBe(true)
  })
})
