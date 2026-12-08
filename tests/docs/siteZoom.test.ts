import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The website's zoom.js, run on a page of two shots and a video. */
const script = readFileSync(join(__dirname, '../../docs/site/zoom.js'), 'utf8')

// jsdom has <dialog> but not showModal or close: these keep what zoom.js reads (open), and focus the dialog as a
// browser does.
const dialog = HTMLDialogElement.prototype as unknown as Record<string, unknown>
const real = { showModal: dialog['showModal'], close: dialog['close'], scrollTo: dialog['scrollTo'] }
// Each run of the script adds a listener to window; it is taken off after each test, so no page's acts on the next.
let added: Array<[string, EventListenerOrEventListenerObject]> = []
const addReal = window.addEventListener.bind(window)

function page() {
  document.body.innerHTML = `
    <div class="shot"><img id="a" src="media/a-dark.avif" data-dark="media/a-dark.avif" data-light="media/a-light.avif" alt="The board"></div>
    <div class="shot"><img id="b" src="media/themes/nord.avif" alt="Nord"></div>
    <div class="shot"><img id="c" src="media/cost-dark.avif" data-no-zoom alt="Cost"></div>
    <div class="shot"><video id="v"></video></div>`
  new Function(script)()
  const view = document.querySelector<HTMLDialogElement>('dialog.zoom')!
  return { view, big: view.querySelector('img')!, a: document.getElementById('a') as HTMLImageElement, b: document.getElementById('b') as HTMLImageElement }
}
/** The large view's file arriving, at the size it was taken. */
function loaded(big: HTMLImageElement, width: number) {
  Object.defineProperty(big, 'naturalWidth', { value: width, configurable: true })
  big.dispatchEvent(new Event('load'))
}

describe("the website's larger view of a screenshot", () => {
  beforeEach(() => {
    added = []
    vi.spyOn(window, 'addEventListener').mockImplementation((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      added.push([type, fn])
      addReal(type, fn, opts)
    })
    dialog['showModal'] = function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
      this.tabIndex = -1
      this.focus()
    }
    dialog['close'] = function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    }
    dialog['scrollTo'] = () => {}
  })
  afterEach(() => {
    delete document.documentElement.dataset['theme']
    for (const [type, fn] of added) window.removeEventListener(type, fn)
    vi.restoreAllMocks()
    Object.assign(dialog, real)
  })

  it('opens a clicked shot as a modal, from its file as taken, named as the shot is', () => {
    const { view, big, a } = page()
    expect(view.open).toBe(false)
    a.click()
    expect(view.open).toBe(true)
    expect(big.src).toMatch(/\/media\/full\/a-dark\.avif$/)
    expect(big.alt).toBe('The board')
    expect(view.getAttribute('aria-label')).toBe('The board')
  })

  it("shows the file as taken at half its width, the app's own size, and only once it has loaded", () => {
    const { big, a, b } = page()
    a.click()
    expect(big.classList.contains('ready')).toBe(false)
    loaded(big, 2880)
    expect(big.style.width).toBe('1440px')
    expect(big.classList.contains('ready')).toBe(true)
    // A gallery tile has a file as taken too, under media/full/themes.
    b.click()
    expect(big.src).toMatch(/\/media\/full\/themes\/nord\.avif$/)
    // Hidden until its own file has loaded: the last shot never shows under this one's name.
    expect(big.classList.contains('ready')).toBe(false)
  })

  it('opens the file for the theme the page shows now', () => {
    const { big, a } = page()
    document.documentElement.dataset['theme'] = 'light'
    a.click()
    expect(big.src).toMatch(/\/media\/full\/a-light\.avif$/)
  })

  it('clears the large view on close, so nothing is fetched for it while closed', () => {
    const { view, big, a } = page()
    a.click()
    loaded(big, 2880)
    view.click()
    expect(big.hasAttribute('src')).toBe(false)
    expect(big.dataset['dark']).toBeUndefined()
    expect(big.classList.contains('ready')).toBe(false)
  })

  it('leaves a shot already at full size alone', () => {
    const { view } = page()
    const cost = document.getElementById('c')!
    expect(cost.getAttribute('role')).toBeNull()
    cost.click()
    expect(view.open).toBe(false)
  })

  it("falls back to the page's own copy, in the page's theme, when the file as taken cannot load", () => {
    const { big, a } = page()
    a.click()
    big.dispatchEvent(new Event('error'))
    expect(big.src).toBe(a.src)
    document.documentElement.dataset['theme'] = 'light'
    a.click()
    big.dispatchEvent(new Event('error'))
    expect(big.src).toMatch(/\/media\/a-light\.avif$/)
    expect(big.style.width).toBe('')
    // The fallback's own load does not size it as a file as taken.
    loaded(big, 1800)
    expect(big.style.width).toBe('')
  })

  it("carries the shot's theme set, as full files, so a theme change reaches the large view", () => {
    const { big, a, b } = page()
    a.click()
    expect(big.dataset['dark']).toBe('media/full/a-dark.avif')
    expect(big.dataset['light']).toBe('media/full/a-light.avif')
    b.click()
    expect(big.dataset['dark']).toBeUndefined()
  })

  it('does not open on hover', () => {
    const { view, a } = page()
    a.dispatchEvent(new MouseEvent('mouseenter'))
    a.dispatchEvent(new MouseEvent('mousemove'))
    a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    expect(view.open).toBe(false)
  })

  it('is a button that opens from the keyboard, and Escape gives the shot focus back', () => {
    const { view, a } = page()
    expect(a.tabIndex).toBe(0)
    expect(a.getAttribute('role')).toBe('button')
    expect(a.getAttribute('aria-label')).toBe('The board. Open larger')
    a.focus()
    a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(view.open).toBe(true)
    expect(document.activeElement).toBe(view)
    // A modal dialog's Escape arrives as its cancel event.
    view.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(view.open).toBe(false)
    expect(document.activeElement).toBe(a)
  })

  it('closes on a click or a scroll of the page, and a video does not open', () => {
    const { view, a } = page()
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
