// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NAVIGATE_CHANNEL, NAVIGATE_PENDING_CHANNEL } from '../../src/shared/navigate'
import { TERMINAL_ACTION_CHANNEL, type TerminalMenuAction } from '../../src/shared/terminal'
import type { OrbitBridge } from '../../src/shared/types'

const listeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>()
const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>()
const send = vi.fn<(channel: string, ...args: unknown[]) => void>()
let exposed: OrbitBridge | null = null
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel)!.add(listener)
    },
    removeListener: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => listeners.get(channel)?.delete(listener),
    invoke: (channel: string, ...args: unknown[]) => invoke(channel, ...args),
    send: (channel: string, ...args: unknown[]) => send(channel, ...args),
  },
  contextBridge: { exposeInMainWorld: (_key: string, api: OrbitBridge) => (exposed = api) },
}))

/** Loads preload fresh, as a new page does. */
async function loadPreload() {
  listeners.clear()
  exposed = null
  vi.resetModules()
  await import('../../src/preload/index')
  const arrive = () => {
    for (const l of listeners.get(NAVIGATE_CHANNEL) ?? []) l({})
  }
  return { bridge: exposed!, arrive }
}

describe('preload orbit:// links', () => {
  beforeEach(() => {
    invoke.mockReset()
    send.mockReset()
  })

  it('holds nothing itself: no link listener until the page subscribes', async () => {
    await loadPreload()
    expect(listeners.get(NAVIGATE_CHANNEL)?.size ?? 0).toBe(0)
  })

  it('takes the waiting link from main with one invoke and passes back what main returns', async () => {
    const { bridge } = await loadPreload()
    invoke.mockResolvedValueOnce('run:r2').mockResolvedValueOnce(null)
    await expect(bridge.pendingNavigate()).resolves.toBe('run:r2')
    await expect(bridge.pendingNavigate()).resolves.toBeNull()
    expect(invoke.mock.calls).toEqual([[NAVIGATE_PENDING_CHANNEL], [NAVIGATE_PENDING_CHANNEL]])
  })

  it('tells the subscriber each time a link arrives, and stops after unsubscribe', async () => {
    const { bridge, arrive } = await loadPreload()
    const cb = vi.fn()
    const off = bridge.onNavigate(cb)
    arrive()
    arrive()
    expect(cb).toHaveBeenCalledTimes(2)
    off()
    arrive()
    expect(cb).toHaveBeenCalledTimes(2)
    expect(listeners.get(NAVIGATE_CHANNEL)?.size).toBe(0)
  })

  it('forwards terminal menu sends and strips the IPC event on terminal action listeners until unsubscribed', async () => {
    const { bridge } = await loadPreload()
    bridge.terminals.menu('t1', true, { x: 10, y: 20 })
    bridge.terminals.copyText('tok-1', 'copied')
    expect(send.mock.calls).toEqual([
      ['orbit:terminals:menu', 't1', true, { x: 10, y: 20 }],
      ['orbit:terminals:copyText', 'tok-1', 'copied'],
    ])

    const seen: [string, TerminalMenuAction][] = []
    const off = bridge.terminals.onAction((id, action) => seen.push([id, action]))
    for (const l of listeners.get(TERMINAL_ACTION_CHANNEL) ?? []) l({ senderId: 1 }, 't1', { kind: 'selectAll' })
    expect(seen).toEqual([['t1', { kind: 'selectAll' }]])
    off()
    expect(listeners.get(TERMINAL_ACTION_CHANNEL)?.size).toBe(0)
  })
})
