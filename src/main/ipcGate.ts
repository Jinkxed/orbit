import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { isOrbitPage } from './navigation'
import { warnOnce } from './skills/common'

/**
 * Whether an IPC call comes from the main frame of Orbit's own page. A subframe, or a page Orbit's window was somehow
 * sent to, never reaches a handler: everything the bridge does (files, sessions, the terminal, the mic) is for Orbit's
 * page alone.
 */
export function fromOrbit(e: Pick<IpcMainEvent | IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  try {
    const frame = e.senderFrame
    return !!frame && frame === e.sender.mainFrame && isOrbitPage(frame.url)
  } catch {
    // A sender or frame already destroyed.
    return false
  }
}

/**
 * `fn` for Orbit's page only: any other caller runs nothing and gets nothing back (an invoke resolves to undefined),
 * logged once per channel so a page that keeps calling does not fill the log.
 */
function gated<E extends IpcMainEvent | IpcMainInvokeEvent>(channel: string, fn: (e: E, ...args: never[]) => unknown) {
  return (e: E, ...args: unknown[]): unknown => {
    if (fromOrbit(e)) return fn(e, ...(args as never[]))
    warnOnce(`ipc\0${channel}`, `refused ${channel}: the caller is not Orbit's own page`)
    return undefined
  }
}

/** ipcMain.handle for Orbit's page only. */
export function handleFromOrbit(channel: string, fn: (e: IpcMainInvokeEvent, ...args: never[]) => unknown): void {
  ipcMain.handle(channel, gated(channel, fn))
}

/** ipcMain.on for Orbit's page only: any other sender's message is dropped. */
export function onFromOrbit(channel: string, fn: (e: IpcMainEvent, ...args: never[]) => void): void {
  ipcMain.on(channel, gated(channel, fn))
}
