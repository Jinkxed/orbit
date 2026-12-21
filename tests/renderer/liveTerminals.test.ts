import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalMenuAction } from '../../src/shared/terminal'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'

interface FakeTerm {
  selection: string
  selectionBounds: { minX: number; maxX: number } | null
  modes: { mouseTrackingMode: 'none' | 'vt200' }
  mouseReports: { button: number; altKey: boolean }[]
  focus: ReturnType<typeof vi.fn>
  paste: ReturnType<typeof vi.fn>
  selectAll: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  hasSelection: () => boolean
  getSelection: () => string
  write: (data: string, cb?: () => void) => void
  onData: () => void
  onResize: () => void
  loadAddon: () => void
  open: (el: HTMLElement) => void
  options: Record<string, unknown>
}

const terms: FakeTerm[] = []

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {},
}))

vi.mock('../../src/renderer/terminal/terminalTheme', () => ({
  terminalTheme: () => ({}),
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    selection = ''
    selectionBounds: { minX: number; maxX: number } | null = null
    modes: { mouseTrackingMode: 'none' | 'vt200' } = { mouseTrackingMode: 'none' }
    mouseReports: { button: number; altKey: boolean }[] = []
    focus = vi.fn()
    paste = vi.fn()
    selectAll = vi.fn()
    dispose = vi.fn()
    options: Record<string, unknown>
    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts }
      terms.push(this)
    }
    hasSelection() {
      return this.selection.length > 0
    }
    getSelection() {
      return this.selection
    }
    write(_data: string, cb?: () => void) {
      cb?.()
    }
    onData() {}
    onResize() {}
    loadAddon() {}
    open(el: HTMLElement) {
      const screen = document.createElement('div')
      screen.className = 'xterm'
      // Simulates xterm's bindMouse mousedown listener: forwards mouse reports when tracking is active.
      screen.addEventListener('mousedown', (e) => {
        if (this.modes.mouseTrackingMode !== 'none' && !(e.altKey && this.options.macOptionClickForcesSelection)) {
          this.mouseReports.push({ button: e.button, altKey: e.altKey })
        }
      })
      // Simulates xterm's rightClickHandler (`Pn` -> `rightClickSelect`): runs unconditionally on contextmenu, keeping a
      // selection only when the pointer falls inside `selectionBounds` and selecting the word under the pointer otherwise.
      screen.addEventListener('contextmenu', (e) => {
        if (e.clientX === 0 && e.clientY === 0) {
          this.selection = 'clobbered-at-origin'
          this.selectionBounds = null
          return
        }
        const insideSelection =
          this.selection.length > 0 &&
          this.selectionBounds !== null &&
          e.clientX >= this.selectionBounds.minX &&
          e.clientX <= this.selectionBounds.maxX
        if (!insideSelection) {
          this.selection = e.clientX >= 150 ? 'other-word' : 'word-under-pointer'
          this.selectionBounds = e.clientX >= 150 ? { minX: 150, maxX: 220 } : { minX: 50, maxX: 110 }
        }
      })
      el.appendChild(screen)
    }
  },
}))

const { hideTerminal, showTerminal } = await import('../../src/renderer/terminal/liveTerminals')

describe('liveTerminals context menu wiring', () => {
  beforeEach(() => {
    terms.length = 0
  })

  it('lets pointer right-clicks select words, stops keyboard contextmenu before xterm clobbers selection, covers padding, and runs actions', () => {
    let onAction: ((id: string, action: TerminalMenuAction) => void) | null = null
    let onChange: ((e: ChangeEvent) => void) | null = null
    const menu = vi.fn()
    const copyText = vi.fn()
    const bridge = {
      terminals: {
        replay: vi.fn(async () => ''),
        input: vi.fn(),
        resize: vi.fn(),
        flow: vi.fn(),
        menu,
        copyText,
        onData: () => () => {},
        onAction: (cb: (id: string, action: TerminalMenuAction) => void) => {
          onAction = cb
          return () => {
            onAction = null
          }
        },
      },
      onChange: (cb: (e: ChangeEvent) => void) => {
        onChange = cb
        return () => {
          onChange = null
        }
      },
    } as unknown as OrbitBridge

    const container = document.createElement('div')
    document.body.appendChild(container)
    showTerminal(bridge, 'term-1', 'run:r1', container, () => {})

    const term = terms[0]!
    expect(term.options.macOptionClickForcesSelection).toBeUndefined()
    const wrapper = container.firstElementChild as HTMLElement
    const xtermEl = wrapper.querySelector('.xterm') as HTMLElement
    const rectSpy = vi.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({
      left: -0.25,
      top: 41.7,
      right: 300,
      bottom: 200,
      width: 300.25,
      height: 158.3,
      x: -0.25,
      y: 41.7,
      toJSON: () => ({}),
    })

    // 1. Pointer right-click (`button: 2`): xterm's bubble listener selects the word under the pointer first, no layout read.
    const mouseRight = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 95 })
    expect(xtermEl.dispatchEvent(mouseRight)).toBe(false)
    expect(term.selection).toBe('word-under-pointer')
    expect(rectSpy).not.toHaveBeenCalled()
    expect(menu).toHaveBeenLastCalledWith('term-1', true, undefined)

    // 2. macOS Ctrl+click (`button: 0, ctrlKey: true`) also behaves as a pointer right-click.
    term.selection = ''
    const ctrlClick = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 60, clientY: 70 })
    expect(xtermEl.dispatchEvent(ctrlClick)).toBe(false)
    expect(term.selection).toBe('word-under-pointer')
    expect(menu).toHaveBeenLastCalledWith('term-1', true, undefined)

    // 3. Mouse-tracking TUIs (tmux, vim, agent TUIs):
    //    - Unselected right-click forwards mousedown to the TUI and stops contextmenu in capture before xterm selects a word or opens Orbit's menu.
    //    - Option+right-click suppresses the TUI mousedown report in capture, lets xterm select the word, and opens Orbit's menu.
    //    - Right-click inside an existing selection keeps that selection and suppresses the TUI mousedown report; right-click
    //      outside the selection selects the newly clicked word and suppresses the TUI mousedown report.
    //    - Right-click in the panel's outer padding opens Orbit's menu.
    term.modes.mouseTrackingMode = 'vt200'
    term.selection = ''
    term.selectionBounds = null
    xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 95 }))
    expect(xtermEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 95 }))).toBe(false)
    expect(term.mouseReports).toEqual([{ button: 2, altKey: false }])
    expect(term.selection).toBe('')
    expect(menu).toHaveBeenCalledTimes(2)

    xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, altKey: true, clientX: 80, clientY: 95 }))
    expect(xtermEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, altKey: true, clientX: 80, clientY: 95 }))).toBe(false)
    expect(term.mouseReports).toHaveLength(1)
    expect(term.selection).toBe('word-under-pointer')
    expect(menu).toHaveBeenCalledTimes(3)
    expect(menu).toHaveBeenLastCalledWith('term-1', true, undefined)

    term.selection = 'already-selected'
    term.selectionBounds = { minX: 50, maxX: 110 }
    xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 95 }))
    expect(xtermEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 95 }))).toBe(false)
    expect(term.mouseReports).toHaveLength(1)
    expect(menu).toHaveBeenCalledTimes(4)
    onAction!('term-1', { kind: 'copy', token: 'tok-inside' })
    expect(copyText).toHaveBeenLastCalledWith('tok-inside', 'already-selected')

    xtermEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, clientX: 180, clientY: 95 }))
    expect(xtermEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 180, clientY: 95 }))).toBe(false)
    expect(term.mouseReports).toHaveLength(1)
    expect(menu).toHaveBeenCalledTimes(5)
    onAction!('term-1', { kind: 'copy', token: 'tok-outside' })
    expect(copyText).toHaveBeenLastCalledWith('tok-outside', 'other-word')

    expect(container.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 95 }))).toBe(false)
    expect(menu).toHaveBeenCalledTimes(6)
    term.modes.mouseTrackingMode = 'none'

    // 4. Keyboard context-menu (`button: 0, ctrlKey: false` at `0, 0`): capture listener stops propagation before xterm
    //    clobbers `term.selection`, and normalizes `-0` / fractional coords to `{ x: 0, y: 42 }`.
    term.selection = 'user-selected-block'
    term.selectionBounds = { minX: 50, maxX: 110 }
    const keyboardMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: 0, clientY: 0 })
    expect(xtermEl.dispatchEvent(keyboardMenu)).toBe(false)
    expect(term.selection).toBe('user-selected-block')
    const anchor = menu.mock.calls.at(-1)![2] as { x: number; y: number }
    expect(Object.is(anchor.x, 0)).toBe(true)
    expect(anchor.y).toBe(42)

    // 5. Actions: copy forwards the one-time token and selection via copyText, paste and selectAll apply to the connected terminal only.
    onAction!('other-term', { kind: 'selectAll' })
    expect(term.selectAll).not.toHaveBeenCalled()
    onAction!('term-1', { kind: 'copy', token: 'tok-abc' })
    expect(copyText).toHaveBeenLastCalledWith('tok-abc', 'user-selected-block')
    onAction!('term-1', { kind: 'paste', text: 'echo hi' })
    expect(term.paste).toHaveBeenCalledWith('echo hi')
    onAction!('term-1', { kind: 'selectAll' })
    expect(term.selectAll).toHaveBeenCalledTimes(1)

    // 6. Hiding detaches container listeners and ignores screen-mutating actions while hidden, while copy still works if needed.
    hideTerminal('term-1', container)
    const afterHide = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 10, clientY: 10 })
    expect(container.dispatchEvent(afterHide)).toBe(true)
    onAction!('term-1', { kind: 'paste', text: 'ignored' })
    expect(term.paste).toHaveBeenCalledTimes(1)

    onChange!({ kind: 'terminals', key: 'run:r1', terminals: [] })
    container.remove()
  })

  it('opens an http or https hyperlink a program prints through Orbit, and ignores any other scheme', () => {
    const bridge = {
      terminals: { replay: vi.fn(async () => ''), input: vi.fn(), resize: vi.fn(), flow: vi.fn(), menu: vi.fn(), copyText: vi.fn(), onData: () => () => {}, onAction: () => () => {} },
      onChange: () => () => {},
    } as unknown as OrbitBridge
    const container = document.createElement('div')
    document.body.appendChild(container)
    const openUrl = vi.fn()
    showTerminal(bridge, 'term-links', 'run:r2', container, openUrl)
    const { activate } = terms[0]!.options.linkHandler as { activate(e: MouseEvent, uri: string): void }
    activate(new MouseEvent('click'), 'https://example.com/docs')
    activate(new MouseEvent('click'), 'file:///etc/passwd')
    activate(new MouseEvent('click'), 'javascript:alert(1)')
    activate(new MouseEvent('click'), 'x-custom://open')
    expect(openUrl.mock.calls).toEqual([['https://example.com/docs']])
    hideTerminal('term-links', container)
    container.remove()
  })
})
