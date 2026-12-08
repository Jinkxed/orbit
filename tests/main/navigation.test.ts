// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { guardNavigation, isAppUrl, onAppReload } from '../../src/main/navigation'

function fakeContents() {
  let openHandler: ((d: { url: string }) => { action: string }) | null = null
  const navListeners: ((e: { preventDefault(): void }, url: string) => void)[] = []
  return {
    setWindowOpenHandler: (h: (d: { url: string }) => { action: string }) => {
      openHandler = h
    },
    on: (event: string, cb: (e: { preventDefault(): void }, url: string) => void) => {
      if (event === 'will-navigate') navListeners.push(cb)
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
  it('denies every new window', () => {
    const wc = fakeContents()
    guardNavigation(wc as never, 'file:///Applications/Orbit.app/out/renderer/index.html')
    expect(wc.open('https://example.com')).toEqual({ action: 'deny' })
    expect(wc.open('file:///etc/passwd')).toEqual({ action: 'deny' })
  })

  it('blocks navigation away from the app URL and allows a reload of it', () => {
    const app = 'file:///Applications/Orbit.app/out/renderer/index.html'
    const wc = fakeContents()
    guardNavigation(wc as never, app)
    expect(wc.navigate('https://evil.example/phish')).toBe(true)
    expect(wc.navigate('file:///etc/passwd')).toBe(true)
    expect(wc.navigate(app)).toBe(false)
    expect(wc.navigate(`${app}#tasks`)).toBe(false)
  })

  it('treats the dev server origin and path as the app', () => {
    expect(isAppUrl('http://localhost:5173/', 'http://localhost:5173/')).toBe(true)
    expect(isAppUrl('http://localhost:5174/', 'http://localhost:5173/')).toBe(false)
    expect(isAppUrl('not a url', 'http://localhost:5173/')).toBe(false)
  })

  it('counts a reload of the app as a reload, and not a blocked navigation, an in-page one or a subframe', () => {
    const app = 'file:///Applications/Orbit.app/out/renderer/index.html'
    let listener: ((d: { url: string; isMainFrame: boolean; isSameDocument: boolean }) => void) | null = null
    const contents = { on: (event: string, cb: typeof listener) => event === 'did-start-navigation' && (listener = cb) }
    const reload = vi.fn()
    onAppReload(contents as never, app, reload)
    listener!({ url: 'file:///Users/chad/Desktop/notes.txt', isMainFrame: true, isSameDocument: false })
    listener!({ url: 'https://example.com/', isMainFrame: true, isSameDocument: false })
    listener!({ url: `${app}#tasks`, isMainFrame: true, isSameDocument: true })
    listener!({ url: app, isMainFrame: false, isSameDocument: false })
    expect(reload).not.toHaveBeenCalled()
    listener!({ url: app, isMainFrame: true, isSameDocument: false })
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
