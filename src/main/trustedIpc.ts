import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { handleFromOrbit, onFromOrbit } from './ipcGate'
import { isOrbitPage } from './navigation'

const renderers = new Map<WebContents, { generation: number; loading: boolean }>()

export function registerTrustedRenderer(contents: WebContents): void {
  const renderer = { generation: 0, loading: true }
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
  return frame && !frame.detached && isOrbitPage(frame.url) ? frame : null
}

/** Holds the exact committed document across a wait, including same-URL reloads. */
export function captureTrustedRenderer({ sender, senderFrame }: IpcMainEvent | IpcMainInvokeEvent): () => boolean {
  const renderer = renderers.get(sender)
  const generation = renderer?.generation
  const frame = trustedFrame(sender)
  return () => !!frame && frame === senderFrame && renderers.get(sender) === renderer &&
    renderer?.generation === generation && trustedFrame(sender) === frame
}

export function trustedHandle(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: never[]) => unknown,
  ready?: Promise<unknown>,
): void {
  handleFromOrbit(channel, (event, ...args: never[]) => {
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

export function trustedOn(
  channel: string,
  handler: (event: IpcMainEvent, ...args: never[]) => void,
): void {
  onFromOrbit(channel, (event, ...args: never[]) => {
    if (captureTrustedRenderer(event)()) handler(event, ...args)
  })
}

export function sendToTrustedRenderer(contents: WebContents, channel: string, ...args: unknown[]): void {
  trustedFrame(contents)?.send(channel, ...args)
}

export function sendToTrustedRenderers(channel: string, ...args: unknown[]): void {
  for (const contents of renderers.keys()) sendToTrustedRenderer(contents, channel, ...args)
}
