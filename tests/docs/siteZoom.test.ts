import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The website's zoom.js, run on a page of two shots and a video, with a pointer that can hover or not. */
const script = readFileSync(join(__dirname, '../../docs/site/zoom.js'), 'utf8')

// jsdom has <dialog> but not its show methods: these keep only what zoom.js reads (open, and which way it opened).
let opened: 'modal' | 'plain' | null = null
// Each run of the script adds listeners to document and window; they are taken off after each test, so no page's
// listeners act on the next one's.
let added: Array<[EventTarget, string, EventListenerOrEventListenerObject]> = []
const addReal = { document: document.addEventListener.bind(document), window: window.addEventListener.bind(window) }
const dialog = HTMLDialogElement.prototype as unknown as Record<string, unknown>
const real = { show: dialog['show'], showModal: dialog['showModal'], close: dialog['close'] }

function page({ hover }: { hover: boolean }) {
  document.body.innerHTML = `
    <a id="link" href="#">A link</a>
    <div class="shot"><img id="a" src="media/a-dark.avif" width="1800" height="1125" data-dark="media/a-dark.avif" data-light="media/a-light.avif" alt="The board"></div>
    <div class="shot"><img id="b" src="media/b-dark.avif" alt="The thread"></div>
    <div class="shot"><video id="v"></video></div>`
  window.matchMedia = vi.fn().mockReturnValue({ matches: hover }) as unknown as typeof window.matchMedia
  new Function(script)()
  const view = document.querySelector<HTMLDialogElement>('dialog.zoom')!
  return { view, big: view.querySelector('img')!, a: document.getElementById('a')!, b: document.getElementById('b')! }
}
const key = (target: EventTarget, k: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
// jsdom lays nothing out: every box is at 0,0, so a pointer there is over the shot and the large view, anywhere else over neither.
const pointerAt = (x: number, y: number) => document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }))
const moveOn = (img: Element) => img.dispatchEvent(new MouseEvent('mousemove', { bubbles: false }))

describe("the website's larger view of a screenshot", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0))
    opened = null
    added = []
    for (const [name, target] of [['document', document], ['window', window]] as const) {
      vi.spyOn(target, 'addEventListener').mockImplementation((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        added.push([target, type, fn])
        addReal[name](type, fn, opts)
      })
    }
    // As a browser's do, both run the dialog focusing steps: with nothing focusable inside, the dialog itself.
    dialog['show'] = function (this: HTMLDialogElement) {
      opened = 'plain'
      this.setAttribute('open', '')
      this.tabIndex = -1
      this.focus()
    }
    dialog['showModal'] = function (this: HTMLDialogElement) {
      opened = 'modal'
      this.setAttribute('open', '')
      this.tabIndex = -1
      this.focus()
    }
    dialog['close'] = function (this: HTMLDialogElement) {
      opened = null
      this.removeAttribute('open')
    }
  })
  afterEach(() => {
    for (const [target, type, fn] of added) target.removeEventListener(type, fn)
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.assign(dialog, real)
  })

  it('opens a clicked shot as a modal named as the shot is, and Escape closes it and gives the shot focus back', () => {
    const { view, big, b } = page({ hover: false })
    expect(view.open).toBe(false)
    b.click()
    vi.runAllTimers()
    expect(opened).toBe('modal')
    expect(view.classList.contains('shown')).toBe(true)
    expect(big.src).toBe((b as HTMLImageElement).src)
    expect(big.alt).toBe('The thread')
    expect(view.getAttribute('aria-label')).toBe('The thread')
    key(document, 'Escape')
    expect(view.open).toBe(false)
    expect(document.activeElement).toBe(b)
  })

  it('opens on a pointer that moved onto a shot and rested, without taking focus, and only where the pointer hovers', () => {
    let { view, a } = page({ hover: true })
    const link = document.getElementById('link')!
    link.focus()
    // A shot that scrolls under a still pointer gets mouseenter but no movement: nothing opens.
    a.dispatchEvent(new MouseEvent('mouseenter'))
    vi.runAllTimers()
    expect(view.open).toBe(false)
    // Passing over it does not open it either.
    moveOn(a)
    vi.advanceTimersByTime(100)
    a.dispatchEvent(new MouseEvent('mouseleave'))
    vi.runAllTimers()
    expect(view.open).toBe(false)
    moveOn(a)
    vi.advanceTimersByTime(250)
    expect(opened).toBe('plain')
    expect(document.activeElement).toBe(link)
    // With nothing focused, a hover leaves nothing focused: the view gives up the focus show() gave it.
    pointerAt(50, 50)
    link.blur()
    a.dispatchEvent(new MouseEvent('mouseleave'))
    moveOn(a)
    vi.advanceTimersByTime(250)
    expect(view.open).toBe(true)
    expect(document.activeElement).not.toBe(view)
    ;({ view, a } = page({ hover: false }))
    moveOn(a)
    vi.runAllTimers()
    expect(view.open).toBe(false)
  })

  it('closes when the pointer leaves both the large view and its shot; a shot still under the pointer waits to be left', () => {
    const { view, a } = page({ hover: true })
    moveOn(a)
    vi.advanceTimersByTime(250)
    pointerAt(0, 0)
    expect(view.open).toBe(true)
    pointerAt(50, 50)
    expect(view.open).toBe(false)
    // Closed with the pointer elsewhere: coming back opens it again at once.
    moveOn(a)
    vi.advanceTimersByTime(250)
    expect(view.open).toBe(true)
    // Closed (by a scroll) with the pointer still over the shot: it waits for the pointer to leave.
    pointerAt(0, 0)
    window.dispatchEvent(new Event('scroll'))
    expect(view.open).toBe(false)
    moveOn(a)
    vi.runAllTimers()
    expect(view.open).toBe(false)
    a.dispatchEvent(new MouseEvent('mouseleave'))
    moveOn(a)
    vi.advanceTimersByTime(250)
    expect(view.open).toBe(true)
  })

  it('is a button that opens from the keyboard', () => {
    const { view, a } = page({ hover: false })
    expect(a.tabIndex).toBe(0)
    expect(a.getAttribute('role')).toBe('button')
    expect(a.getAttribute('aria-label')).toBe('The board. Open larger')
    a.focus()
    key(a, 'Enter')
    expect(opened).toBe('modal')
    key(document, 'Escape')
    expect(view.open).toBe(false)
    expect(document.activeElement).toBe(a)
  })

  it("carries the shot's theme set so a theme change reaches the large view", () => {
    const { big, a, b } = page({ hover: false })
    a.click()
    expect(big.dataset['dark']).toBe('media/a-dark.avif')
    expect(big.dataset['light']).toBe('media/a-light.avif')
    b.click()
    expect(big.dataset['dark']).toBeUndefined()
  })

  it('keeps the shot\'s shape while the large file loads, and a view closed before its first frame is not marked shown', () => {
    const { view, big, a, b } = page({ hover: false })
    a.click()
    expect(big.getAttribute('width')).toBe('1800')
    expect(big.getAttribute('height')).toBe('1125')
    view.click()
    vi.runAllTimers()
    expect(view.classList.contains('shown')).toBe(false)
    b.click()
    expect(big.hasAttribute('width')).toBe(false)
  })

  it('closes on a click or a scroll, and a video does not open', () => {
    const { view, a } = page({ hover: false })
    a.click()
    view.click()
    expect(view.open).toBe(false)
    a.click()
    window.dispatchEvent(new Event('scroll'))
    expect(view.open).toBe(false)
    document.getElementById('v')!.click()
    expect(view.open).toBe(false)
  })
})
