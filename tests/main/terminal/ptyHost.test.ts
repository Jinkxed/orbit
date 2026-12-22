// @vitest-environment node
import type { IPty } from 'node-pty'
import { afterEach, expect, it, vi } from 'vitest'
import { PtyHost } from '../../../src/main/terminal/ptyHost'
import { TerminalManager, type HostChannel } from '../../../src/main/terminal/manager'

afterEach(() => vi.useRealTimers())

it('refuses an agent terminal whose folder changed while its launch was queued', () => {
  const spawn = vi.fn()
  const send = vi.fn()
  const host = new PtyHost(spawn, send)
  host.handle({ type: 'spawn', id: 'agent', file: 'fixture', args: [], cwd: process.cwd(), cwdId: '0:0:0', env: {}, cols: 80, rows: 24 })
  expect(send).toHaveBeenCalledWith({ type: 'failed', id: 'agent', message: expect.stringContaining('folder changed') })
  expect(spawn).not.toHaveBeenCalled()
})

it('slows only hidden idle shells, probing on show and before cleanup', async () => {
  vi.useFakeTimers()
  const jobs = new Map<number, number>()
  const children = vi.fn(async () => jobs)
  const foreground = vi.fn(() => 'zsh')
  let receive: Parameters<HostChannel['onMessage']>[0]
  const kill = vi.fn()
  const host = new PtyHost(() => ({
    pid: 42, get process() { return foreground() }, kill, onData() {}, onExit() {},
  }) as unknown as IPty, (msg) => receive(msg), children)
  const manager = new TerminalManager(() => ({
    post: (msg) => host.handle(msg), onMessage: (fn) => { receive = fn }, onExit() {}, kill() {},
  }), { changed() {}, data() {} }, async () => new Map())
  const cwd = process.cwd()
  const shell = manager.open('shell', 'shell', { file: '/bin/zsh', args: [], cwd, env: {} }, { cols: 80, rows: 24 })
  manager.visible(shell.id, true)
  await vi.advanceTimersByTimeAsync(2000)
  expect(children).toHaveBeenCalledTimes(3)
  manager.visible(shell.id, false)
  children.mockClear()
  foreground.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(children).toHaveBeenCalledTimes(6)
  expect(foreground).toHaveBeenCalledTimes(6)

  // Started just after the last poll. Cleanup must discover it before deciding to hang up.
  jobs.set(42, 1)
  expect(await manager.closeInside(cwd, false)).toBe(0)
  expect(children).toHaveBeenCalledTimes(7)
  expect(kill).not.toHaveBeenCalled()
  expect(manager.busyCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(children).toHaveBeenCalledTimes(9)
  jobs.clear()
  await vi.advanceTimersByTimeAsync(1000)
  expect(manager.busyCount()).toBe(0)
  jobs.set(42, 1)
  manager.visible(shell.id, true)
  await vi.advanceTimersByTimeAsync(0)
  expect(manager.busyCount()).toBe(1)
})

it('shares one slow poll across terminals that went idle at different times', async () => {
  vi.useFakeTimers()
  const children = vi.fn(async () => new Map())
  const host = new PtyHost(() => ({
    pid: 42, process: 'zsh', onData() {}, onExit() {},
  }) as unknown as IPty, () => {}, children)
  const shell = { type: 'spawn' as const, file: '/bin/zsh', args: [], cwd: process.cwd(), env: {}, cols: 80, rows: 24 }
  host.handle({ ...shell, id: 'one' })
  await vi.advanceTimersByTimeAsync(4000)
  host.handle({ ...shell, id: 'two' })
  await vi.advanceTimersByTimeAsync(1000)
  children.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(children).toHaveBeenCalledTimes(6)
})
