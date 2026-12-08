import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { isUuid } from '../../shared/guards'
import { checkTerminalSize, isTerminalKind, TERMINAL_DATA_CHANNEL, TERMINAL_INPUT_MAX } from '../../shared/terminal'
import { parseSessionRef } from '../sessions'
import type { TerminalManager } from './manager'
import type { SessionTerminals } from './sessionTerminals'

/** Sends a terminal's output to every window, apart from the change events (it comes far more often). */
export function sendTerminalData(id: string, data: string): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(TERMINAL_DATA_CHANNEL, id, data)
}

/**
 * The terminal panel's channels. Keystrokes and sizes are one-way sends; the rest answer. Every call waits for `ready`
 * (the database and supervisor), as the rest of Orbit's IPC does. Nothing a terminal shows or is sent is logged.
 */
export function registerTerminalIpc(ready: Promise<unknown>, sessions: SessionTerminals, terminals: TerminalManager): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, async (_e, ...args: unknown[]) => {
      await ready
      return fn(...args)
    })
  const terminalId = (id: unknown): string => {
    if (!isUuid(id)) throw new Error('Invalid terminal')
    return id
  }
  handle('orbit:terminals:list', (ref) => sessions.list(parseSessionRef(ref)))
  handle('orbit:terminals:open', (ref, kind, cols, rows) => {
    if (!isTerminalKind(kind)) throw new Error('Invalid terminal kind')
    return sessions.open(parseSessionRef(ref), kind, checkTerminalSize(cols, rows))
  })
  handle('orbit:terminals:cancel', (ref) => sessions.cancel(parseSessionRef(ref)))
  handle('orbit:terminals:replay', (id) => terminals.replay(terminalId(id)))
  handle('orbit:terminals:close', (id) => terminals.close(terminalId(id)))
  ipcMain.on('orbit:terminals:input', (_e, id: unknown, data: unknown) => {
    if (isUuid(id) && typeof data === 'string' && data.length <= TERMINAL_INPUT_MAX) terminals.input(id, data)
  })
  // Each window's pauses, so one that goes away (closed, reloaded, crashed) before catching up lets its ptys read again.
  const pausedBy = new Map<WebContents, Set<string>>()
  ipcMain.on('orbit:terminals:flow', (e, id: unknown, paused: unknown) => {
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
  ipcMain.on('orbit:terminals:resize', (_e, id: unknown, cols: unknown, rows: unknown) => {
    if (!isUuid(id)) return
    try {
      terminals.resize(id, checkTerminalSize(cols, rows))
    } catch {
      // A size out of bounds (a panel collapsed to nothing) is ignored; the next one applies.
    }
  })
}
