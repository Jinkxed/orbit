// @vitest-environment node
import type { MenuItemConstructorOptions, PopupOptions } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TERMINAL_ACTION_CHANNEL, TERMINAL_COPY_MAX, type TerminalInfo } from '../../../src/shared/terminal'
import { deferred } from '../../deferred'
import { clickMenuItem, menuShape } from '../helpers'
import { strangerEvents } from '../orbitEvent'

const ipcListeners = new Map<string, (event: unknown, ...args: unknown[]) => void>()
const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const popups: { items: MenuItemConstructorOptions[]; options: PopupOptions }[] = []
let hasPlainText: () => Promise<boolean> = async () => true
let readPlainText: () => Promise<string> = async () => 'pasted line'
const writtenTexts: string[] = []
let windowForSender: { isDestroyed(): boolean } | null = null

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: () => windowForSender,
  },
  clipboard: {
    has: () => hasPlainText(),
    readText: () => readPlainText(),
    writeText: async (text: string) => {
      writtenTexts.push(text)
    },
  },
  ipcMain: {
    handle: (channel: string, cb: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, cb)
    },
    on: (channel: string, cb: (event: unknown, ...args: unknown[]) => void) => {
      ipcListeners.set(channel, cb)
    },
  },
  Menu: {
    buildFromTemplate: (items: MenuItemConstructorOptions[]) => ({
      popup: (options: PopupOptions) => popups.push({ items, options }),
    }),
  },
}))

const { registerTerminalIpc } = await import('../../../src/main/terminal/ipc')

const TERM_ID = '11111111-1111-4111-8111-111111111111'

const { rendererFixture } = await import('../trustedRendererFixture')
const active: ReturnType<typeof rendererFixture>[] = []

function fakeSender(zoom = 1) {
  const renderer = rendererFixture({ zoom })
  active.push(renderer)
  return renderer
}

describe('registerTerminalIpc context menu and copyText channels', () => {
  let records: Map<string, TerminalInfo>

  beforeEach(() => {
    for (const renderer of active.splice(0)) renderer.destroy()
    ipcListeners.clear()
    popups.length = 0
    writtenTexts.length = 0
    hasPlainText = async () => true
    readPlainText = async () => 'pasted line'
    windowForSender = { isDestroyed: () => false }
    records = new Map([
      [
        TERM_ID,
        {
          id: TERM_ID,
          key: 'run:r1',
          kind: 'shell',
          running: true,
          exitCode: null,
          signal: null,
          error: null,
          closed: false,
          busy: false,
        },
      ],
    ])
    registerTerminalIpc(
      Promise.resolve(),
      {} as never,
      {
        get: (id: string) => records.get(id) ?? null,
        replay: () => '',
        close: async () => {},
        input: () => {},
        flow: () => {},
        resize: () => {},
      } as never,
    )
  })

  it('rejects unsolicited or malformed copyText calls, enforces one-time Copy tokens, and ignores malformed menu requests', async () => {
    const copyText = ipcListeners.get('orbit:terminals:copyText')!
    const menu = ipcListeners.get('orbit:terminals:menu')!
    const { event, sent, navigate } = fakeSender()

    // Unsolicited clipboard writes without a native Copy click are dropped.
    copyText(event, 'forged-token', 'unsolicited')
    copyText(event, 42, 'unsolicited')
    expect(writtenTexts).toEqual([])

    menu(event, 'not-a-uuid', true, undefined)
    menu(event, '22222222-2222-4222-8222-222222222222', true, undefined)
    menu(event, TERM_ID, 'not-a-boolean', undefined)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(0)

    // Native Copy click mints a single-use token scoped to the sender, bounded by TERMINAL_COPY_MAX, and invalidated by navigation.
    menu(event, TERM_ID, true, undefined)
    await new Promise((r) => setImmediate(r))
    clickMenuItem(popups[0]!.items, 'Copy')
    const copyAction = sent[0]?.[2] as { kind: 'copy'; token: string }
    expect(copyAction.kind).toBe('copy')
    copyText(fakeSender().event, copyAction.token, 'wrong-sender')
    copyText(event, 'wrong-token', 'wrong-token')
    expect(writtenTexts).toEqual([])
    copyText(event, copyAction.token, 'copied terminal output')
    copyText(event, copyAction.token, 'replayed')
    expect(writtenTexts).toEqual(['copied terminal output'])

    sent.length = 0
    clickMenuItem(popups[0]!.items, 'Copy')
    const oversizedToken = (sent[0]?.[2] as { kind: 'copy'; token: string }).token
    copyText(event, oversizedToken, 'x'.repeat(TERMINAL_COPY_MAX + 1))
    expect(writtenTexts).toEqual(['copied terminal output'])

    sent.length = 0
    clickMenuItem(popups[0]!.items, 'Copy')
    const staleToken = (sent[0]?.[2] as { kind: 'copy'; token: string }).token
    navigate()
    copyText(event, staleToken, 'after-reload')
    expect(writtenTexts).toEqual(['copied terminal output'])
  })

  it('dispatches Copy, Paste and Select All with zoom-scaled anchors, and drops Paste if the terminal exits or page reloads', async () => {
    const menu = ipcListeners.get('orbit:terminals:menu')!
    const { event, sent, navigate, commit } = fakeSender(1.5)

    menu(event, TERM_ID, true, { x: -0, y: 24 })
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(1)
    expect(menuShape(popups[0]!.items)).toEqual(['Copy', 'Paste', '---', 'Select All'])
    expect(popups[0]!.options).toEqual({ window: windowForSender, x: 0, y: 36 })

    clickMenuItem(popups[0]!.items, 'Copy')
    clickMenuItem(popups[0]!.items, 'Paste')
    await new Promise((r) => setImmediate(r))
    clickMenuItem(popups[0]!.items, 'Select All')

    expect(sent).toEqual([
      [TERMINAL_ACTION_CHANNEL, TERM_ID, { kind: 'copy', token: expect.any(String) }],
      [TERMINAL_ACTION_CHANNEL, TERM_ID, { kind: 'paste', text: 'pasted line' }],
      [TERMINAL_ACTION_CHANNEL, TERM_ID, { kind: 'selectAll' }],
    ])

    // If main-frame navigation happens while clipboard.readText() awaits, Paste is suppressed.
    sent.length = 0
    const read = deferred<string>()
    readPlainText = () => read.promise
    clickMenuItem(popups[0]!.items, 'Paste')
    navigate()
    read.resolve('stale paste')
    await new Promise((r) => setImmediate(r))
    expect(sent).toEqual([])

    commit()
    // Open a fresh menu and verify that if the terminal exits while open, Paste becomes a no-op while Copy still works.
    readPlainText = async () => 'pasted line'
    menu(event, TERM_ID, true, undefined)
    await new Promise((r) => setImmediate(r))
    records.set(TERM_ID, { ...records.get(TERM_ID)!, running: false, exitCode: 0 })
    clickMenuItem(popups[1]!.items, 'Paste')
    clickMenuItem(popups[1]!.items, 'Copy')
    await new Promise((r) => setImmediate(r))
    expect(sent).toEqual([[TERMINAL_ACTION_CHANNEL, TERM_ID, { kind: 'copy', token: expect.any(String) }]])
  })

  it('skips clipboard checks for ended terminals, handles slot preemption, mid-await exit, navigation or crash, and ignores destroyed senders', async () => {
    const menu = ipcListeners.get('orbit:terminals:menu')!
    const { event, navigate, commit, crash, destroy } = fakeSender()
    let hasCalls = 0
    hasPlainText = async () => {
      hasCalls++
      return true
    }

    // Ended terminal skips clipboard.has completely and disables Paste.
    records.set(TERM_ID, { ...records.get(TERM_ID)!, running: false, exitCode: 1 })
    menu(event, TERM_ID, false, undefined)
    await new Promise((r) => setImmediate(r))
    expect(hasCalls).toBe(0)
    expect(menuShape(popups[0]!.items)).toEqual(['!Copy', '!Paste', '---', 'Select All'])

    // Running terminal that exits while clipboard.has awaits builds the menu with Paste disabled.
    let has = deferred<boolean>()
    records.set(TERM_ID, { ...records.get(TERM_ID)!, running: true, exitCode: null })
    hasPlainText = () => has.promise
    menu(event, TERM_ID, true, undefined)
    records.set(TERM_ID, { ...records.get(TERM_ID)!, running: false, exitCode: 0 })
    has.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(menuShape(popups[1]!.items)).toEqual(['Copy', '!Paste', '---', 'Select All'])

    // A newer terminal menu request preempts an earlier pending one on the same WebContents.
    records.set(TERM_ID, { ...records.get(TERM_ID)!, running: true, exitCode: null })
    const firstMenu = deferred<boolean>()
    hasPlainText = () => firstMenu.promise
    menu(event, TERM_ID, false, undefined)
    hasPlainText = async () => true
    menu(event, TERM_ID, true, undefined)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)
    expect(menuShape(popups[2]!.items)).toEqual(['Copy', 'Paste', '---', 'Select All'])
    firstMenu.resolve(false)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    // Main-frame navigation and renderer crash both cancel an in-flight menu request.
    has = deferred<boolean>()
    hasPlainText = () => has.promise
    menu(event, TERM_ID, true, undefined)
    navigate()
    has.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    commit()
    has = deferred<boolean>()
    hasPlainText = () => has.promise
    menu(event, TERM_ID, true, undefined)
    crash()
    has.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)

    // Destroyed sender aborts popup and makes earlier item clicks safe no-ops.
    has = deferred<boolean>()
    hasPlainText = () => has.promise
    menu(event, TERM_ID, true, undefined)
    destroy()
    has.resolve(true)
    await new Promise((r) => setImmediate(r))
    expect(popups).toHaveLength(3)
    expect(() => clickMenuItem(popups[1]!.items, 'Select All')).not.toThrow()
  })
})

describe('registerTerminalIpc senders', () => {
  it('answers and listens only to the main frame of Orbit’s page', async () => {
    ipcHandlers.clear()
    ipcListeners.clear()
    const sessions = { list: vi.fn(async () => []) }
    const terminals = { input: vi.fn() }
    registerTerminalIpc(Promise.resolve(), sessions as never, terminals as never)
    const list = ipcHandlers.get('orbit:terminals:list')!
    const input = ipcListeners.get('orbit:terminals:input')!
    const ref = { type: 'run', id: 'run-1' }
    for (const e of strangerEvents()) {
      expect(await list(e, ref)).toBeUndefined()
      input(e, TERM_ID, 'ls\r')
    }
    expect(sessions.list).not.toHaveBeenCalled()
    expect(terminals.input).not.toHaveBeenCalled()
    const { event } = fakeSender()
    await list(event, ref)
    input(event, TERM_ID, 'ls\r')
    expect(sessions.list).toHaveBeenCalledTimes(1)
    expect(terminals.input).toHaveBeenCalledWith(TERM_ID, 'ls\r')
  })
})
