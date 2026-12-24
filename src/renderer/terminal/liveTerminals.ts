/**
 * The window's xterm.js terminals, one per Orbit terminal, kept for the window's life rather than the panel's: leaving
 * a session and coming back finds its terminal as it was (a TUI's screen included), its element moved into the new
 * panel. A terminal first shown in this window starts from what main kept of its output (replay); one main no longer
 * lists is let go. Output, input and sizes go between it and main; nothing of it is logged.
 */
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { inputPieces, withoutReplies } from '../../shared/terminal'
import { httpUrl } from '../../shared/urls'
import type { OrbitBridge } from '../../shared/types'
import { onThemeChange } from '../theme/core'
import { terminalTheme } from './terminalTheme'

interface Live {
  term: Terminal
  fit: FitAddon
  /** The session it belongs to, as main's change events name it. */
  key: string
  /** The element xterm draws into, moved between panels. */
  element: HTMLDivElement
  /**
   * Main's replay has not come back yet: output that comes meanwhile is dropped, as the replay holds it (main sends the
   * output it read before the replay ahead of the replay's answer, on the same channel). Output after it is drawn behind
   * the replay, in order.
   */
  awaitingReplay: boolean
  /**
   * The replay is still being drawn: what xterm answers to queries in it (cursor position, device attributes) is not
   * sent, as they were answered when they were new.
   */
  quiet: boolean
  /** Output handed to xterm and not yet drawn, in UTF-16 code units, and whether main was asked to stop reading. */
  backlog: number
  paused: boolean
  /** A size waiting to go to main (resizeLater). */
  resizeTimer: ReturnType<typeof setTimeout> | null
  /** Detaches the context-menu listeners attached to the panel container currently showing this terminal. */
  detachMenu: (() => void) | null
}

/** How long a new size settles before it goes to the pty: a drag of the panel's edge sends one, not one per frame. */
const RESIZE_SETTLE_MS = 80
/** Output not yet drawn past which main stops reading the pty, and below which it reads again. */
const BACKLOG_HIGH = 4 * 1024 * 1024
const BACKLOG_LOW = 512 * 1024

const lives = new Map<string, Live>()
let wired = false
let theme: ITheme | null = null
let font = ''

/** The font the page uses for code. */
const monoFont = (): string => getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'

/** Hands output to xterm, telling main to stop reading the pty while too much of it is not drawn yet. */
function draw(bridge: OrbitBridge, id: string, live: Live, data: string, then?: () => void): void {
  live.backlog += data.length
  if (!live.paused && live.backlog > BACKLOG_HIGH) {
    live.paused = true
    bridge.terminals.flow(id, true)
  }
  live.term.write(data, () => {
    live.backlog -= data.length
    if (live.paused && live.backlog < BACKLOG_LOW) {
      live.paused = false
      bridge.terminals.flow(id, false)
    }
    then?.()
  })
}

/**
 * Once per window: output for a terminal whose replay is in goes straight to it (before that, the replay carries it); a
 * terminal its session no longer lists is let go; every terminal follows the color and text themes as they change.
 */
function wire(bridge: OrbitBridge): void {
  if (wired) return
  wired = true
  bridge.terminals.onData((id, data) => {
    const live = lives.get(id)
    if (live && !live.awaitingReplay) draw(bridge, id, live, data)
  })
  bridge.terminals.onAction((id, action) => {
    const live = lives.get(id)
    if (!live) return
    if (action.kind === 'copy') {
      bridge.terminals.copyText(action.token, live.term.getSelection())
    } else if (!live.element.isConnected) {
      return
    } else if (action.kind === 'paste') {
      live.term.focus()
      live.term.paste(action.text)
    } else if (action.kind === 'selectAll') {
      live.term.selectAll()
    }
  })
  bridge.onChange((e) => {
    if (e.kind !== 'terminals') return
    for (const [id, live] of lives) if (live.key === e.key && !e.terminals.some((t) => t.id === id)) dropTerminal(bridge, id)
  })
  onThemeChange('color', () => {
    const next = terminalTheme()
    const nextFont = monoFont()
    const changed = JSON.stringify(next) !== JSON.stringify(theme)
    if (!changed && nextFont === font) return
    theme = next
    font = nextFont
    for (const live of lives.values()) {
      if (changed) live.term.options.theme = next
      live.term.options.fontFamily = nextFont
    }
  })
}

/** Sends a terminal's size to main once it has settled. */
function resizeLater(bridge: OrbitBridge, id: string, live: Live, cols: number, rows: number): void {
  if (live.resizeTimer) clearTimeout(live.resizeTimer)
  live.resizeTimer = setTimeout(() => {
    live.resizeTimer = null
    bridge.terminals.resize(id, cols, rows)
  }, RESIZE_SETTLE_MS)
}

/**
 * Wires the terminal panel container's right-click and keyboard context menu to main's native terminal menu. Keyboard
 * invocations (`button === 0 && !ctrlKey`, or `(0, 0)`) and unselected non-Option right-clicks inside a mouse-tracking
 * TUI are intercepted in capture phase before xterm's `.xterm` `contextmenu` listener runs (`rightClickSelect` ignores
 * `mouseTrackingMode` and would otherwise highlight the clicked word); secondary `mousedown` presses that open Orbit's
 * menu inside a mouse-tracking TUI are also stopped before xterm forwards them to the pty.
 */
function attachMenu(bridge: OrbitBridge, id: string, live: Live, container: HTMLElement): () => void {
  const isKeyboard = (e: MouseEvent) => (e.button === 0 && !e.ctrlKey) || (e.clientX === 0 && e.clientY === 0)
  const isSecondaryPress = (e: MouseEvent) => e.button === 2 || (e.button === 0 && e.ctrlKey)
  const inMouseTrackedXterm = (e: MouseEvent) =>
    live.element.contains(e.target as Node | null) && live.term.modes.mouseTrackingMode !== 'none'
  const onMouseDownCapture = (e: MouseEvent) => {
    if (isSecondaryPress(e) && inMouseTrackedXterm(e) && (live.term.hasSelection() || e.altKey)) {
      e.preventDefault()
      e.stopPropagation()
      live.term.focus()
    }
  }
  const onCapture = (e: MouseEvent) => {
    if (!isKeyboard(e)) {
      if (inMouseTrackedXterm(e) && !live.term.hasSelection() && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }
    e.preventDefault()
    e.stopPropagation()
    live.term.focus()
    const box = live.element.getBoundingClientRect()
    bridge.terminals.menu(id, live.term.hasSelection(), {
      x: Math.round(box.left) || 0,
      y: Math.round(box.top) || 0,
    })
  }
  const onBubble = (e: MouseEvent) => {
    if (isKeyboard(e)) return
    e.preventDefault()
    live.term.focus()
    bridge.terminals.menu(id, live.term.hasSelection(), undefined)
  }
  container.addEventListener('mousedown', onMouseDownCapture, true)
  container.addEventListener('contextmenu', onCapture, true)
  container.addEventListener('contextmenu', onBubble)
  return () => {
    container.removeEventListener('mousedown', onMouseDownCapture, true)
    container.removeEventListener('contextmenu', onCapture, true)
    container.removeEventListener('contextmenu', onBubble)
  }
}

/** Opens a terminal hyperlink through `openUrl` when it is http or https; any other scheme (file:, a custom one) does nothing. */
export function openTerminalLink(uri: string, openUrl: (url: string) => void): void {
  if (httpUrl(uri)) openUrl(uri)
}

/** Shows terminal `id` of session `key` in `container`, made the first time (and filled from main's replay) or moved there. */
export function showTerminal(bridge: OrbitBridge, id: string, key: string, container: HTMLElement, openUrl: (url: string) => void): void {
  wire(bridge)
  let live = lives.get(id)
  if (!live) {
    const element = document.createElement('div')
    element.style.height = '100%'
    container.appendChild(element)
    theme ??= terminalTheme()
    font ||= monoFont()
    const term = new Terminal({
      fontFamily: font,
      fontSize: 12,
      lineHeight: 1.15,
      scrollback: 5000,
      theme,
      macOptionIsMeta: true,
      // OSC 52 clipboard reads stay off: a program in the terminal cannot read Chad's clipboard.
      allowProposedApi: false,
      // A hyperlink a program prints (OSC 8) opens like the links the addon finds: http and https only, in the browser.
      linkHandler: { activate: (_e, uri) => openTerminalLink(uri, openUrl) },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    // Links open in the browser, http(s) only (the addon finds those alone).
    term.loadAddon(new WebLinksAddon((_e, uri) => openUrl(uri)))
    // xterm's DOM renderer, not its WebGL one: at a 2x pixel ratio the WebGL renderer drew nothing in Chrome and threw
    // nothing either (seen 2026-12-07), so no fallback would have caught it.
    term.open(element)
    const made: Live = {
      term,
      fit,
      key,
      element,
      awaitingReplay: true,
      quiet: true,
      backlog: 0,
      paused: false,
      resizeTimer: null,
      detachMenu: null,
    }
    live = made
    lives.set(id, made)
    term.onData((data) => {
      // While the replay draws, only what xterm answers to the queries in it is held back; Chad's typing goes.
      const typed = made.quiet ? withoutReplies(data) : data
      if (typed) for (const piece of inputPieces(typed)) bridge.terminals.input(id, piece)
    })
    term.onResize(({ cols, rows }) => resizeLater(bridge, id, made, cols, rows))
    const drawn = () => void (made.quiet = false)
    void bridge.terminals.replay(id).then(
      (kept) => {
        made.awaitingReplay = false
        if (lives.get(id) === made) draw(bridge, id, made, kept, drawn)
      },
      () => {
        made.awaitingReplay = false
        drawn()
      },
    )
  } else if (live.element.parentElement !== container) {
    live.detachMenu?.()
    live.detachMenu = null
    container.appendChild(live.element)
  }
  live.detachMenu ??= attachMenu(bridge, id, live, container)
  fitTerminal(id)
}

/**
 * Claude draws one screen at the size of the last terminal that resized. When focus returns here after another
 * terminal attached, the pty still has our dimensions. Change one row first so it actually reports the resize.
 */
export function reclaimSharedSize(bridge: OrbitBridge, id: string): void {
  const live = lives.get(id)
  if (!live?.element.isConnected) return
  const { cols, rows } = live.term
  bridge.terminals.resize(id, cols, rows > 1 ? rows - 1 : 2)
  resizeLater(bridge, id, live, cols, rows)
}

/** Takes a terminal's screen out of `container` (another is shown there now); the terminal itself is kept. */
export function hideTerminal(id: string, container: HTMLElement): void {
  const live = lives.get(id)
  if (live?.element.parentElement === container) {
    live.detachMenu?.()
    live.detachMenu = null
    live.element.remove()
  }
}

/** Fits a shown terminal to its container (its size goes to the pty through onResize). */
export function fitTerminal(id: string): void {
  const live = lives.get(id)
  if (!live?.element.isConnected || live.element.clientHeight === 0) return
  try {
    live.fit.fit()
  } catch {
    // Not laid out yet: the next resize fits it.
  }
}

/** Puts the keyboard in a shown terminal. */
export const focusTerminal = (id: string): void => lives.get(id)?.term.focus()

/** Lets a terminal go (closed, or replaced by a new one of its kind); a pty it had paused reads again. */
function dropTerminal(bridge: OrbitBridge, id: string): void {
  const live = lives.get(id)
  if (!live) return
  lives.delete(id)
  if (live.resizeTimer) clearTimeout(live.resizeTimer)
  if (live.paused) bridge.terminals.flow(id, false)
  live.detachMenu?.()
  live.detachMenu = null
  live.term.dispose()
  live.element.remove()
}
