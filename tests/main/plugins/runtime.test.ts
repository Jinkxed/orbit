// @vitest-environment node
import { EventEmitter } from 'node:events'
import type { BrowserWindow, WebFrameMain } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PLUGIN_ENTRY, PLUGIN_READY } from '../../../src/shared/plugins/bridge'
import { deferred } from '../../deferred'
import { pluginProtocol } from '../../../src/main/plugins/protocol'

type TestEvent = { sender: unknown; senderFrame: unknown }
type Handler = (event: TestEvent, ...args: unknown[]) => void

const partitions: ReturnType<typeof mockSession>[] = []

function mockSession() {
  const events = new EventEmitter()
  return Object.assign(events, {
    setPermissionCheckHandler: vi.fn<(handler: () => boolean) => void>(),
    setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn<(handler: () => boolean) => void>(),
    webRequest: {
      onBeforeRequest: vi.fn<(handler: (request: { url: string }, reply: (value: { cancel: boolean }) => void) => void) => void>(),
    },
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    clearStorageData: vi.fn(async () => {}),
  })
}

class View extends EventEmitter {
  readonly handlers = new Map<string, Handler>()
  readonly frame = { detached: false, url: '', send: vi.fn() }
  readonly webContents = Object.assign(new EventEmitter(), {
    ipc: {
      handle: (channel: string, handler: Handler) => this.handlers.set(channel, handler),
      removeHandler: (channel: string) => this.handlers.delete(channel),
    },
    mainFrame: this.frame,
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn<(handler: () => { action: string }) => void>(),
    isDestroyed: () => this.destroyed,
    close: vi.fn(() => {
      this.destroyed = true
      this.webContents.emit('destroyed')
    }),
    loadURL: async (url: string) => {
      this.webContents.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false })
      this.frame.url = url
    },
  })
  private destroyed = false
  setVisible = vi.fn()

  constructor(readonly options: unknown) { super() }
}

vi.mock('electron', () => ({
  WebContentsView: View,
  session: {
    fromPartition: (key: string, options: unknown) => {
      expect(key).not.toMatch(/^persist:/)
      expect(options).toEqual({ cache: false })
      const partition = mockSession()
      partitions.push(partition)
      return partition
    },
  },
}))

const { invalidatePluginViews, openPluginView } = await import('../../../src/main/plugins/runtime')
const source = { repositoryId: 'repo', ownerId: 'publisher', pluginId: 'shortcut' }
const input = { source, name: 'Shortcut', code: new TextEncoder().encode('/* synthetic view */') }

function ownerFixture() {
  return Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false,
  })
}
function fixture(owner = ownerFixture()) {
  const guest = openPluginView(owner as unknown as BrowserWindow, input)
  const view = guest.view as unknown as View
  const event = { sender: view.webContents, senderFrame: view.frame as unknown as WebFrameMain }
  return { guest, view, event, owner }
}

beforeEach(() => { partitions.length = 0 })

describe('local plugin protocol', () => {
  it('serves only the generated document and copied, verified entry bytes', async () => {
    const code = Uint8Array.of(65)
    const assets = pluginProtocol('fixture', 'Short <cut>', code)
    code[0] = 66
    const page = assets.handle(new Request(assets.document))
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(page.headers.get('connection-allowlist')).toBe('(response-origin); webrtc=block')
    expect(await page.text()).toContain('Short &lt;cut&gt;')
    const entry = () => new URL('entry.js', assets.document)
    expect(await assets.handle(new Request(entry())).text()).toBe('A')
    expect(assets.handle(new Request(entry(), { method: 'POST' })).status).toBe(404)
    for (const url of ['orbit-plugin://other/entry.js', 'file:///fixture.txt', 'https://example.test/']) {
      expect(assets.allows(url)).toBe(false)
      expect(assets.handle(new Request(url)).status).toBe(404)
    }
  })
})

describe('plugin view activation', () => {
  it('isolates the session and restricts requests, device grants, windows and navigation', async () => {
    const { guest, view } = fixture()
    const partition = partitions[0]!
    await guest.loaded
    expect(view.options).toMatchObject({
      webPreferences: {
        session: partition, sandbox: true, contextIsolation: true,
        nodeIntegration: false, nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true,
      },
    })
    expect(partition.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false)
    expect(partition.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false)
    const respond = vi.fn()
    const filter = partition.webRequest.onBeforeRequest.mock.calls[0]![0]
    filter({ url: view.frame.url }, respond)
    filter({ url: 'https://example.test/' }, respond)
    expect(respond.mock.calls).toEqual([[{ cancel: false }], [{ cancel: true }]])
    expect(view.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    const preventDefault = vi.fn()
    view.webContents.emit('will-frame-navigate', { preventDefault })
    view.webContents.emit('will-redirect', { preventDefault })
    partition.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(3)
    guest.dispose()
  })

  it('accepts one registration from the exact frame and delivers only bounded entries for its source', async () => {
    const { guest, view, event } = fixture()
    await guest.loaded
    const ready = view.handlers.get(PLUGIN_READY)!
    const entry = { kind: 'action', token: 'opaque-token', theme: { foreground: '#fff' } } as const
    expect(guest.deliver({ ...source, ownerId: 'other' }, entry)).toBe(false)
    expect(guest.deliver(source, { ...entry, token: 'a'.repeat(129) })).toBe(false)
    expect(guest.deliver(source, entry)).toBe(true)
    expect(() => ready({ ...event, sender: {} })).toThrow('Invalid plugin view registration')
    expect(() => ready({ ...event, senderFrame: { ...view.frame } })).toThrow('Invalid plugin view registration')
    expect(() => ready(event, 'unexpected')).toThrow('Invalid plugin view registration')
    expect(view.frame.send).not.toHaveBeenCalled()
    ready(event)
    expect(() => ready(event)).toThrow('Invalid plugin view registration')
    expect(view.frame.send).toHaveBeenCalledExactlyOnceWith(PLUGIN_ENTRY, entry)
    view.frame.detached = true
    expect(guest.deliver(source, { kind: 'tab', theme: {} })).toBe(false)
    guest.dispose()
  })

  it('invalidates an activation on replacement, owner closure and guest reload', async () => {
    const { guest, view, event, owner } = fixture()
    await guest.loaded
    const staleReady = view.handlers.get(PLUGIN_READY)!
    const replacement = fixture(owner)
    await replacement.guest.loaded
    expect(view.webContents.close).toHaveBeenCalledTimes(1)
    expect(() => staleReady(event)).toThrow('Invalid plugin view registration')
    expect(guest.deliver(source, { kind: 'tab', theme: {} })).toBe(false)
    replacement.view.webContents.emit('did-start-navigation', {
      isMainFrame: true, isSameDocument: false, url: replacement.view.frame.url,
    })
    expect(replacement.guest.deliver(source, { kind: 'tab', theme: {} })).toBe(false)
    await Promise.resolve()
    expect(replacement.view.webContents.close).toHaveBeenCalledTimes(1)
    const last = fixture(owner)
    await last.guest.loaded
    owner.emit('closed')
    expect(last.view.webContents.close).toHaveBeenCalledTimes(1)
    expect(partitions.every((partition) => partition.protocol.unhandle.mock.calls.length === 1)).toBe(true)
  })
})

it('closes matching project guests in every window and drops a pending guest reply', async () => {
  const response = deferred()
  const channels = Array.from({ length: 2 }, () => ({
    checkApproval: vi.fn(),
    check: vi.fn(),
    call: vi.fn(() => response.promise),
    dispose: vi.fn(),
  }))
  const guests = channels.map(channel =>
    openPluginView(ownerFixture() as unknown as BrowserWindow, { ...input, projects: true }, channel))
  const unrelated = openPluginView(ownerFixture() as unknown as BrowserWindow, {
    ...input, source: { ...source, pluginId: 'other' },
  })
  const calls = []
  for (const guest of guests) {
    await guest.loaded
    const view = guest.view as unknown as View
    const event = { sender: view.webContents, senderFrame: view.frame }
    view.handlers.get(PLUGIN_READY)!(event)
    calls.push({ invoke: view.handlers.get('orbit-plugin:projects')!, event })
  }
  const { invoke, event } = calls[0]!
  const reply = expect(invoke(event, 'read', {})).rejects.toThrow('denied')
  invalidatePluginViews(source)
  response.resolve()
  await reply
  for (const [index, guest] of guests.entries()) {
    expect(guest.alive()).toBe(false)
    expect(channels[index]!.dispose).toHaveBeenCalledOnce()
    await expect(calls[index]!.invoke(calls[index]!.event, 'read', {})).rejects.toThrow('denied')
  }
  expect(unrelated.alive()).toBe(true)
  unrelated.dispose()
})
