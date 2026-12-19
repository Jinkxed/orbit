import { randomUUID } from 'node:crypto'
import { BrowserWindow, type WebContents } from 'electron'
import { isRecord, isUuid } from '../../shared/guards'
import { parsePluginEntry } from '../../shared/plugins/bridge'
import { pluginKey } from '../../shared/plugins/install'
import type { SessionRef } from '../../shared/thread'
import { parseSessionRef } from '../sessions'
import { captureTrustedRenderer, trustedHandle } from '../trustedIpc'
import type { PluginInstaller } from './install'
import { openPluginView } from './runtime'

export const RETURN_LIFETIME_MS = 5 * 60_000
type SessionExists = (session: SessionRef) => boolean

/** Only Orbit's controls can redeem a reference. Looking it up consumes it even if the conversation disappeared. */
export function conversationReturn(session: SessionRef, exists: SessionExists, now = Date.now) {
  const token = randomUUID()
  const expires = now() + RETURN_LIFETIME_MS
  let available = true
  return {
    token,
    take(): SessionRef | null {
      const valid = available && now() < expires
      available = false
      return valid && exists(session) ? session : null
    },
  }
}

function checkedBounds(input: unknown, window: BrowserWindow) {
  if (!isRecord(input) || !['x', 'y', 'width', 'height'].every((key) =>
    typeof input[key] === 'number' && Number.isFinite(input[key]))) return null
  const zoom = window.webContents.getZoomFactor()
  const [width, height] = window.getContentSize()
  const clip = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value * zoom)))
  const { x, y, width: w, height: h } = input as Record<'x' | 'y' | 'width' | 'height', number>
  const left = clip(x, width)
  const top = clip(y, height)
  const right = clip(x + w, width)
  const bottom = clip(y + h, height)
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
}

type Activation = {
  requestId: string
  window: BrowserWindow
  current(): boolean
  view?: ReturnType<typeof openPluginView>
  back?: ReturnType<typeof conversationReturn>
}

export function registerPluginSurfaces(installer: PluginInstaller, exists: SessionExists): void {
  const active = new WeakMap<WebContents, Activation>()
  const close = (sender: WebContents, activation: Activation) => {
    if (active.get(sender) !== activation) return
    active.delete(sender)
    activation.view?.dispose()
  }
  const find = (sender: WebContents, requestId: unknown): Activation | undefined => {
    const activation = active.get(sender)
    return activation && activation.requestId === requestId && activation.current() ? activation : undefined
  }

  trustedHandle('orbit:pluginSurface:open', async (event, requestId: unknown, plugin: unknown, theme: unknown, target: unknown) => {
    const sender = event.sender
    const window = BrowserWindow.fromWebContents(sender)
    if (!window || !isUuid(requestId) || typeof plugin !== 'string' || plugin.length > 110 ||
        !/^[0-9]+:[0-9]+:[a-z][a-z0-9-]*$/.test(plugin)) throw new Error('Invalid plugin view')
    const entry = parsePluginEntry({ kind: 'tab', theme })
    if (!entry) throw new Error('Invalid plugin theme')
    const session = target === undefined ? null : parseSessionRef(target)
    if (session && (session.id.length > 256 || !exists(session))) throw new Error('The conversation is no longer available')
    const prior = active.get(sender)
    if (prior) close(sender, prior)
    const activation: Activation = { requestId, window, current: captureTrustedRenderer(event) }
    active.set(sender, activation)
    try {
      const bundle = await installer.view(plugin.split(':')[2]!)
      if (find(sender, requestId) !== activation || pluginKey(bundle.source) !== plugin) {
        throw new Error('The plugin selection changed')
      }
      const guest = openPluginView(window, bundle)
      activation.view = guest
      if (session) activation.back = conversationReturn(session, exists)
      const delivered = guest.deliver(bundle.source, activation.back
        ? { kind: 'action', theme: entry.theme, token: activation.back.token }
        : entry)
      if (!delivered) throw new Error('The plugin view could not receive its entry')
      await guest.loaded
      if (find(sender, requestId) !== activation || !guest.alive()) throw new Error('The plugin view was closed')
      return { returnAvailable: !!activation.back }
    } catch (error) {
      close(sender, activation)
      throw error
    }
  })

  trustedHandle('orbit:pluginSurface:layout', (event, requestId: unknown, bounds: unknown) => {
    const activation = find(event.sender, requestId)
    if (!activation?.view?.alive()) return
    const clipped = checkedBounds(bounds, activation.window)
    const { view } = activation.view
    if (clipped) view.setBounds(clipped)
    view.setVisible(!!clipped)
  })
  trustedHandle('orbit:pluginSurface:close', (event, requestId: unknown) => {
    const activation = find(event.sender, requestId)
    if (activation) close(event.sender, activation)
  })
  trustedHandle('orbit:pluginSurface:return', (event, requestId: unknown) => {
    const activation = find(event.sender, requestId)
    if (!activation?.view?.alive()) return null
    const session = activation.back?.take() ?? null
    close(event.sender, activation)
    return session
  })
}
