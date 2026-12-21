import { captureTrustedRenderer, sendToTrustedRenderers, trustedHandle, trustedOn } from '../trustedIpc'
import { randomUUID } from 'node:crypto'
import { BrowserWindow, clipboard, Menu, type WebContents } from 'electron'
import { isUuid } from '../../shared/guards'
import {
  checkTerminalSize,
  isTerminalKind,
  TERMINAL_ACTION_CHANNEL,
  TERMINAL_COPY_MAX,
  TERMINAL_DATA_CHANNEL,
  TERMINAL_INPUT_MAX,
  type TerminalMenuAction,
} from '../../shared/terminal'
import { claimMenuSlot, menuAnchor, terminalMenuTemplate } from '../contextMenu'
import { parseSessionRef } from '../sessions'
import { QUITTING } from '../supervisor'
import type { TerminalManager } from './manager'
import type { SessionTerminals } from './sessionTerminals'

/** Sends a terminal's output to every window, apart from the change events (it comes far more often). */
export function sendTerminalData(id: string, data: string): void {
  sendToTrustedRenderers(TERMINAL_DATA_CHANNEL, id, data)
}

/**
 * The terminal panel's channels. Keystrokes and sizes are one-way sends; the rest answer. Every call waits for `ready`
 * (the database and supervisor), as the rest of Orbit's IPC does. Nothing a terminal shows or is sent is logged.
 */
export function registerTerminalIpc(ready: Promise<unknown>, sessions: SessionTerminals, terminals: TerminalManager, quitting = () => false): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    trustedHandle(channel, (_event, ...args: unknown[]) => fn(...args), ready)
  const terminalId = (id: unknown): string => {
    if (!isUuid(id)) throw new Error('Invalid terminal')
    return id
  }
  handle('orbit:terminals:list', (ref) => sessions.list(parseSessionRef(ref)))
  handle('orbit:terminals:open', (ref, kind, cols, rows) => {
    if (quitting()) throw new Error(QUITTING)
    if (!isTerminalKind(kind)) throw new Error('Invalid terminal kind')
    return sessions.open(parseSessionRef(ref), kind, checkTerminalSize(cols, rows))
  })
  handle('orbit:terminals:cancel', (ref) => sessions.cancel(parseSessionRef(ref)))
  handle('orbit:terminals:replay', (id) => terminals.replay(terminalId(id)))
  handle('orbit:terminals:close', (id) => terminals.close(terminalId(id)))
  trustedOn('orbit:terminals:input', (_e, id: unknown, data: unknown) => {
    if (!quitting() && isUuid(id) && typeof data === 'string' && data.length <= TERMINAL_INPUT_MAX) terminals.input(id, data)
  })
  trustedOn('orbit:terminals:visible', (_e, id: unknown, visible: unknown) => {
    if (isUuid(id) && typeof visible === 'boolean') terminals.visible(id, visible)
  })
  // Each window's pauses, so one that goes away (closed, reloaded, crashed) before catching up lets its ptys read again.
  const pausedBy = new Map<WebContents, Set<string>>()
  trustedOn('orbit:terminals:flow', (e, id: unknown, paused: unknown) => {
    if (!isUuid(id) || typeof paused !== 'boolean') return
    let mine = pausedBy.get(e.sender)
    if (paused && !mine) {
      mine = new Set()
      pausedBy.set(e.sender, mine)
      const sender = e.sender
      const release = () => {
        sender.off('render-process-gone', release)
        sender.off('did-start-navigation', reload)
        for (const held of pausedBy.get(sender) ?? []) terminals.flow(held, false)
        pausedBy.delete(sender)
      }
      // A new page in the window (a reload), not a route change within the page.
      const reload = (details: { isSameDocument: boolean; isMainFrame: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) release()
      }
      sender.once('destroyed', release)
      sender.on('render-process-gone', release)
      sender.on('did-start-navigation', reload)
    }
    if (paused) mine!.add(id)
    else mine?.delete(id)
    terminals.flow(id, paused)
  })
  trustedOn('orbit:terminals:resize', (_e, id: unknown, cols: unknown, rows: unknown) => {
    if (!isUuid(id)) return
    try {
      terminals.resize(id, checkTerminalSize(cols, rows))
    } catch {
      // A size out of bounds (a panel collapsed to nothing) is ignored; the next one applies.
    }
  })
  const copyTokens = new WeakMap<WebContents, { token: string; isCurrent: () => boolean }>()
  trustedOn('orbit:terminals:copyText', (e, token: unknown, text: unknown) => {
    const pending = copyTokens.get(e.sender)
    if (!pending || typeof token !== 'string' || pending.token !== token) return
    copyTokens.delete(e.sender)
    if (!pending.isCurrent() || e.sender.isDestroyed()) return
    if (typeof text === 'string' && text.length > 0 && text.length <= TERMINAL_COPY_MAX) {
      void clipboard.writeText(text).catch(() => {})
    }
  })
  trustedOn('orbit:terminals:menu', (e, id: unknown, hasSelection: unknown, anchor: unknown) => {
    const initial = isUuid(id) ? terminals.get(id) : null
    if (!initial || typeof hasSelection !== 'boolean') return
    const sender = e.sender
    const menuIsCurrent = claimMenuSlot(sender)
    const frame = e.senderFrame
    const rendererIsCurrent = captureTrustedRenderer(e)
    const isCurrent = () => menuIsCurrent() && rendererIsCurrent()
    const send = (action: TerminalMenuAction) => {
      if (isCurrent() && !sender.isDestroyed()) frame?.send(TERMINAL_ACTION_CHANNEL, initial.id, action)
    }
    void (async () => {
      const clipboardHasText = initial.running ? await clipboard.has('text/plain').catch(() => false) : false
      const win = BrowserWindow.fromWebContents(sender)
      const current = terminals.get(initial.id)
      if (!isCurrent() || !win || win.isDestroyed() || sender.isDestroyed() || !current) return
      const pos = menuAnchor(anchor, typeof sender.getZoomFactor === 'function' ? sender.getZoomFactor() : 1)
      const template = terminalMenuTemplate({
        hasSelection,
        running: current.running,
        clipboardHasText,
        onCopy: () => {
          if (!terminals.get(initial.id) || !isCurrent() || sender.isDestroyed()) return
          const token = randomUUID()
          copyTokens.set(sender, { token, isCurrent })
          frame?.send(TERMINAL_ACTION_CHANNEL, initial.id, { kind: 'copy', token })
        },
        onPaste: () => {
          if (!terminals.get(initial.id)?.running) return
          void clipboard
            .readText()
            .catch(() => '')
            .then((text) => {
              if (text && terminals.get(initial.id)?.running) send({ kind: 'paste', text })
            })
        },
        onSelectAll: () => {
          if (terminals.get(initial.id)) send({ kind: 'selectAll' })
        },
      })
      Menu.buildFromTemplate(template).popup({ window: win, ...(pos ?? {}) })
    })().catch(() => {})
  })
}
