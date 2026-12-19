import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { session, WebContentsView, type BrowserWindow, type WebFrameMain } from 'electron'
import { parsePluginEntry, PLUGIN_ENTRY, PLUGIN_READY } from '../../shared/plugins/bridge'
import { samePluginSource } from '../../shared/plugins/install'
import type { PluginSource, PluginViewEntry } from '../../shared/plugins/manifest'
import { PLUGIN_SCHEME, pluginProtocol } from './protocol'

/** The installer must supply the verified entry bytes for this activation. */
export interface VerifiedPluginView {
  source: PluginSource
  name: string
  code: Uint8Array
}

const MAX_VIEW_BYTES = 2 * 1024 * 1024
const activeViews = new WeakMap<BrowserWindow, () => void>()
const openViews = new Map<() => void, PluginSource>()

export function invalidatePluginViews(source: PluginSource): void {
  for (const [close, current] of openViews) {
    if (samePluginSource(current, source)) close()
  }
}

/** One activation. Frame identity, permissions and pending entries expire with this object. */
export function openPluginView(owner: BrowserWindow, { source, name, code }: VerifiedPluginView) {
  if (!code.byteLength || code.byteLength > MAX_VIEW_BYTES) throw new Error('Invalid plugin view size')

  const activation = randomUUID()
  const assets = pluginProtocol(activation, name, code)
  const partition = session.fromPartition(`orbit-plugin-${activation}`, { cache: false })
  partition.setPermissionCheckHandler(() => false)
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  partition.setDevicePermissionHandler(() => false)
  partition.on('will-download', (event) => event.preventDefault())
  partition.webRequest.onBeforeRequest((request, reply) => reply({ cancel: !assets.allows(request.url) }))
  partition.protocol.handle(PLUGIN_SCHEME, assets.handle)

  const view = new WebContentsView({
    webPreferences: {
      session: partition,
      preload: join(__dirname, '../preload/plugin.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  })
  const contents = view.webContents
  const ownerContents = owner.webContents
  const identity = { ...source }
  let disposed = false
  let retiring = false
  let initialNavigation = true
  let frame: WebFrameMain | null = null
  let pending: PluginViewEntry | null = null

  const currentFrame = (candidate: WebFrameMain | null): candidate is WebFrameMain => (
    !disposed && !retiring && !contents.isDestroyed() && candidate !== null && !candidate.detached &&
    candidate === contents.mainFrame && candidate.url === assets.document
  )

  function dispose() {
    if (disposed) return
    disposed = true
    openViews.delete(dispose)
    if (activeViews.get(owner) === dispose) activeViews.delete(owner)
    pending = null
    frame = null
    owner.removeListener('closed', dispose)
    ownerContents.off('did-start-navigation', ownerNavigation)
    ownerContents.off('render-process-gone', dispose)
    if (!owner.isDestroyed()) owner.contentView.removeChildView(view)
    if (!contents.isDestroyed()) {
      contents.ipc.removeHandler(PLUGIN_READY)
      contents.close({ waitForBeforeUnload: false })
    }
    partition.protocol.unhandle(PLUGIN_SCHEME)
    // The retired partition remains closed to requests through its lifetime.
    partition.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }))
    void partition.clearStorageData().catch(() => {})
  }

  function ownerNavigation(details: { isMainFrame: boolean; isSameDocument: boolean }) {
    if (details.isMainFrame && !details.isSameDocument) dispose()
  }

  // No cross-document navigation after the host loads this exact generated URL.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('content-bounds-updated', (event) => event.preventDefault())
  contents.on('will-frame-navigate', (event) => event.preventDefault())
  contents.on('will-redirect', (event) => event.preventDefault())
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    if (initialNavigation && details.url === assets.document) {
      initialNavigation = false
    } else {
      pending = null
      frame = null
      retiring = true
      queueMicrotask(dispose)
    }
  })
  contents.on('render-process-gone', dispose)
  contents.once('destroyed', dispose)
  owner.once('closed', dispose)
  ownerContents.on('render-process-gone', dispose)
  ownerContents.on('did-start-navigation', ownerNavigation)

  contents.ipc.handle(PLUGIN_READY, (event, ...args) => {
    if (event.sender !== contents || !currentFrame(event.senderFrame) || frame !== null || args.length) {
      throw new Error('Invalid plugin view registration')
    }
    frame = event.senderFrame
    if (pending) {
      frame.send(PLUGIN_ENTRY, pending)
      pending = null
    }
  })

  activeViews.get(owner)?.()
  activeViews.set(owner, dispose)
  openViews.set(dispose, identity)
  view.setVisible(false)
  owner.contentView.addChildView(view)
  const loaded = contents.loadURL(assets.document).catch((error: unknown) => {
    dispose()
    throw error
  })

  function deliver(target: PluginSource, payload: PluginViewEntry): boolean {
    if (disposed || retiring || !samePluginSource(target, identity)) return false
    const entry = parsePluginEntry(payload)
    if (!entry) return false
    if (frame === null) {
      pending = entry
      return true
    }
    if (!currentFrame(frame)) return false
    frame.send(PLUGIN_ENTRY, entry)
    return true
  }

  return { view, loaded, deliver, dispose, alive: () => !disposed && !retiring && !contents.isDestroyed() }
}
