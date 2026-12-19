import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { isAppUrl } from './navigation'

const renderers = new Map<WebContents, { url: string; generation: number; loading: boolean }>()

export function registerTrustedRenderer(contents: WebContents, url: string): void {
  const renderer = { url, generation: 0, loading: true }
  renderers.set(contents, renderer)
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      renderer.generation++
      renderer.loading = true
    }
  })
  contents.on('did-navigate', () => { renderer.loading = false })
  contents.on('render-process-gone', () => {
    renderer.generation++
    renderer.loading = true
  })
  contents.once('destroyed', () => { renderers.delete(contents) })
}

function trustedFrame(contents: WebContents) {
  const renderer = renderers.get(contents)
  if (!renderer || renderer.loading || contents.isDestroyed()) return null
  const frame = contents.mainFrame
  return frame && !frame.detached && isAppUrl(frame.url, renderer.url) ? frame : null
}

/** Holds the exact committed document across a wait, including same-URL reloads. */
export function captureTrustedRenderer({ sender, senderFrame }: IpcMainEvent | IpcMainInvokeEvent): () => boolean {
  const renderer = renderers.get(sender)
  const generation = renderer?.generation
  const frame = trustedFrame(sender)
  return () => !!frame && frame === senderFrame && renderers.get(sender) === renderer &&
    renderer?.generation === generation && trustedFrame(sender) === frame
}

export function trustedHandle<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown,
  ready?: Promise<unknown>,
): void {
  ipcMain.handle(channel, (event, ...args: Args) => {
    const current = captureTrustedRenderer(event)
    const invoke = () => {
      if (!current()) throw new Error('Untrusted Orbit renderer')
      const result = handler(event, ...args)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).then((value) => {
          if (!current()) throw new Error('Orbit renderer changed')
          return value
        })
      }
      return result
    }
    if (!current()) throw new Error('Untrusted Orbit renderer')
    return ready ? ready.then(invoke) : invoke()
  })
}

export function trustedOn<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainEvent, ...args: Args) => void,
): void {
  ipcMain.on(channel, (event, ...args: Args) => {
    if (captureTrustedRenderer(event)()) handler(event, ...args)
  })
}

export function sendToTrustedRenderer(contents: WebContents, channel: string, ...args: unknown[]): void {
  trustedFrame(contents)?.send(channel, ...args)
}

export function sendToTrustedRenderers(channel: string, ...args: unknown[]): void {
  for (const contents of renderers.keys()) sendToTrustedRenderer(contents, channel, ...args)
}
