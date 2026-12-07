import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCROLLBAR_LINGER_MS, USER_SCROLL_MS, showScrollbarsWhileScrolling } from '../../src/renderer/scrollbars'

const scroll = (el: EventTarget) => el.dispatchEvent(new Event('scroll'))
/** An input event the way the browser sends it: from its target, bubbling to the document. */
const input = (type: string, target: EventTarget = document, init: PointerEventInit & KeyboardEventInit = {}) =>
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), init))
const marked = (el: Element) => el.hasAttribute('data-scrolling')

describe('scrollbars show only while the user scrolls', () => {
  let stop: () => void
  let thread: HTMLElement
  let message: HTMLElement
  let list: HTMLElement
  let composer: HTMLTextAreaElement

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    thread = document.body.appendChild(document.createElement('div'))
    message = thread.appendChild(document.createElement('p'))
    list = document.body.appendChild(document.createElement('div'))
    composer = document.body.appendChild(document.createElement('textarea'))
    stop = showScrollbarsWhileScrolling()
  })

  afterEach(() => {
    stop()
    thread.remove()
    list.remove()
    composer.remove()
    vi.useRealTimers()
  })

  /** A wheel turn over a scroller's content and the scroll it causes. */
  const wheel = (el: Element) => {
    input('wheel', el.firstElementChild ?? el)
    scroll(el)
  }

  it('marks only the element the user scrolls, and unmarks it once it has been still', () => {
    expect(marked(thread)).toBe(false)
    wheel(thread)
    expect(marked(thread)).toBe(true)
    expect(marked(list)).toBe(false)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS)
    expect(marked(thread)).toBe(false)
  })

  it('keeps the bar while scrolling goes on, counting the linger from the last scroll', () => {
    wheel(thread)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS - 100)
    wheel(thread)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS - 100)
    expect(marked(thread)).toBe(true)
    vi.advanceTimersByTime(100)
    expect(marked(thread)).toBe(false)
  })

  it('marks a scroller once and holds one timer for it, however many frames a gesture scrolls', () => {
    const mark = vi.spyOn(thread, 'setAttribute')
    for (let frame = 0; frame < 60; frame++) {
      wheel(thread)
      vi.advanceTimersByTime(16)
    }
    expect(mark).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    expect(marked(thread)).toBe(true)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS)
    expect(marked(thread)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('times each scroller apart', () => {
    wheel(thread)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS - 100)
    wheel(list)
    vi.advanceTimersByTime(100)
    expect(marked(thread)).toBe(false)
    expect(marked(list)).toBe(true)
  })

  it('leaves the bar hidden for scrolls the app makes itself, like a thread following new output', () => {
    scroll(thread)
    expect(marked(thread)).toBe(false)
    input('wheel', message)
    vi.advanceTimersByTime(USER_SCROLL_MS + 1)
    scroll(thread)
    expect(marked(thread)).toBe(false)
  })

  it('does not credit a wheel over one scroller to an app scroll of another', () => {
    input('wheel', list)
    scroll(thread)
    expect(marked(thread)).toBe(false)
  })

  it('counts momentum shortly after the wheel that started it, and scrolling keys anywhere', () => {
    input('wheel', message)
    vi.advanceTimersByTime(USER_SCROLL_MS - 50)
    scroll(thread)
    expect(marked(thread)).toBe(true)
    input('keydown', document.body, { key: 'PageDown' })
    scroll(list)
    expect(marked(list)).toBe(true)
  })

  it('does not count other keys, or typing in a field, so a thread following output stays bare', () => {
    for (const key of ['Escape', 'Enter', 'k', 'Meta']) {
      input('keydown', document.body, { key })
      scroll(thread)
    }
    input('keydown', composer, { key: 'ArrowDown' })
    input('keydown', composer, { key: ' ' })
    scroll(thread)
    expect(marked(thread)).toBe(false)
  })

  it("does not show the bar for a press held in a scroller's content while the app scrolls it", () => {
    input('pointerdown', message)
    vi.advanceTimersByTime(USER_SCROLL_MS + 1)
    scroll(thread)
    expect(marked(thread)).toBe(false)
  })

  it('shows the bar while a held pointer drags the thumb, however long, and not after release', () => {
    input('pointerdown', thread)
    vi.advanceTimersByTime(5000)
    scroll(thread)
    expect(marked(thread)).toBe(true)
    input('pointerup', thread)
    vi.advanceTimersByTime(5000)
    scroll(list)
    expect(marked(list)).toBe(false)
  })

  it('keeps a held press through focus moving between elements', () => {
    const other = document.body.appendChild(document.createElement('input'))
    composer.focus()
    input('pointerdown', thread)
    other.focus()
    input('keydown', document.body, { key: 'ArrowDown' })
    vi.advanceTimersByTime(USER_SCROLL_MS + 1)
    scroll(thread)
    expect(marked(thread)).toBe(true)
    other.remove()
  })

  it('forgets a press when the window loses focus, or a buttonless move shows its release was missed', () => {
    input('pointerdown', thread)
    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(USER_SCROLL_MS + 1)
    scroll(thread)
    expect(marked(thread)).toBe(false)

    input('pointerdown', list)
    input('pointermove', list, { buttons: 1 })
    vi.advanceTimersByTime(USER_SCROLL_MS + 1)
    scroll(list)
    expect(marked(list)).toBe(true)
    input('pointermove', document.body, { buttons: 0 })
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS)
    scroll(list)
    expect(marked(list)).toBe(false)
  })

  it('ignores the document scrolling (the app page never does)', () => {
    input('keydown', document.body, { key: 'PageDown' })
    scroll(document)
    expect(marked(document.documentElement)).toBe(false)
  })

  it('stops listening and clears its marks on cleanup', () => {
    wheel(thread)
    stop()
    expect(marked(thread)).toBe(false)
    wheel(list)
    expect(marked(list)).toBe(false)
  })

  it("leaves a later install's marks alone when the stopped one's timers fire", () => {
    wheel(thread)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS - 100)
    stop()
    stop = showScrollbarsWhileScrolling()
    wheel(thread)
    vi.advanceTimersByTime(100)
    expect(marked(thread)).toBe(true)
    vi.advanceTimersByTime(SCROLLBAR_LINGER_MS)
    expect(marked(thread)).toBe(false)
  })
})

describe('styled bars only where the system draws classic ones', () => {
  afterEach(() => vi.restoreAllMocks())

  /** The system bar's width as the probe measures it: 0 for overlay bars. */
  const systemBar = (width: number) => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100 - width)
  }
  const mode = () => document.documentElement.dataset.scrollbars

  it('turns them on for classic bars, leaves overlay bars to the system, and turns them off on cleanup', () => {
    systemBar(15)
    let stop = showScrollbarsWhileScrolling()
    expect(mode()).toBe('classic')
    stop()
    expect(mode()).toBeUndefined()
    systemBar(0)
    stop = showScrollbarsWhileScrolling()
    expect(mode()).toBeUndefined()
    stop()
  })

  it('measures again when the window regains focus, and not when focus moves between elements', () => {
    systemBar(0)
    const stop = showScrollbarsWhileScrolling()
    const field = document.body.appendChild(document.createElement('input'))
    systemBar(15)
    field.focus()
    field.blur()
    expect(mode()).toBeUndefined()
    window.dispatchEvent(new Event('focus'))
    expect(mode()).toBe('classic')
    field.remove()
    stop()
  })

  it('leaves no probe behind', () => {
    systemBar(15)
    const stop = showScrollbarsWhileScrolling()
    expect(document.querySelector('[data-scrollbar-probe]')).toBeNull()
    stop()
  })
})
