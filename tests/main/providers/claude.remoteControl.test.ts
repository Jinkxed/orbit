import { describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter, REMOTE_CONTROL_UNAVAILABLE, type ClaudeAdapterOptions } from '../../../src/main/providers/claude/adapter'
import type { NormalizedEvent, RunConfig } from '../../../src/main/providers/types'
import { FakeClaude } from './fakeClaude'
import { noSkills } from './fakeAppServer'
import { msg } from '../helpers'

type Json = Record<string, unknown>

const SESSION = '11111111-2222-4333-8444-555555555555'

const cfg = (over: Partial<RunConfig> = {}): RunConfig => ({
  runId: 'run-1',
  folder: '/tmp/orbit-test-folder',
  model: 'claude-haiku-5-5',
  permissionProfile: 'auto',
  title: 'Fix login',
  ...over,
})

/** A child whose initialize answers `init` (Claude Code 2.1.319 answered remote_control_available), then one turn. */
const turnAfter = (init: Json): Json[] => [
  { type: 'control_response', response: { subtype: 'success', request_id: 'init', response: { commands: [], ...init } } },
  { type: 'system', subtype: 'init', session_id: 's' },
  { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' },
]
const AVAILABLE = turnAfter({ remote_control_available: true, remote_control_auto_enable: false })

/** The run's live child's Remote Control as the adapter holds it (what it last asked), or undefined with no live child. */
const remoteOf = (adapter: ClaudeAdapter, runId = 'run-1'): { on: boolean | null } | undefined =>
  (adapter as unknown as { sessions: Map<string, { proc: { remote: { on: boolean | null } } | null }> }).sessions.get(runId)?.proc?.remote

/** `atSpawn`: lines each child writes as it starts, before Orbit asks it anything. */
function setup(lines: Json[], remoteControl: FakeClaude['remoteControl'] = 'ack', extra: Partial<ClaudeAdapterOptions> = {}, atSpawn: Json[] = []) {
  const children: FakeClaude[] = []
  let changes = 0
  const adapter = new ClaudeAdapter({
    injectSkills: noSkills,
    pendingJobs: async () => [],
    binPath: '/fake/claude',
    env: {},
    newSessionId: () => SESSION,
    onRemoteControlChange: () => changes++,
    ...extra,
    spawn: () => {
      const child = new FakeClaude(lines)
      child.remoteControl = remoteControl
      for (const line of atSpawn) child.emitLine(line)
      children.push(child)
      return child
    },
  })
  const events: { runId: string; e: NormalizedEvent }[] = []
  adapter.onEvent((runId, e) => events.push({ runId, e }))
  const completed = (runId = 'run-1') => events.filter((x) => x.runId === runId && x.e.type === 'turn.completed').length
  const waitFor = (pred: () => boolean) => vi.waitFor(() => expect(pred()).toBe(true), { timeout: 10_000 })
  /** What each remote_control request asked: its enabled and name. */
  const asked = (child = children[0]!) => child.controlRequests('remote_control').map((m) => m['request'] as Json)
  return { adapter, children, events, completed, waitFor, asked, changes: () => changes }
}

describe('Claude Remote Control', () => {
  it('turns it on after initialize, named for the run, when the setting is on and the account has it', async () => {
    const { adapter, completed, waitFor, asked } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1)
    expect(asked()).toEqual([{ subtype: 'remote_control', enabled: true, name: 'Fix login' }])
    expect(adapter.remoteControlStatus()).toEqual({ state: 'on' })
  })

  it('a run with no title is named for its folder', async () => {
    const { adapter, waitFor, asked } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg({ title: undefined }), msg('hi'))
    await waitFor(() => asked().length === 1)
    expect(asked()[0]).toEqual({ subtype: 'remote_control', enabled: true, name: 'orbit-test-folder' })
  })

  it('sends nothing while the setting is off, or never given', async () => {
    for (const setting of [undefined, false]) {
      const { adapter, children, completed, waitFor, asked, changes } = setup(AVAILABLE)
      if (setting !== undefined) adapter.setRemoteControl(setting)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => completed() === 1)
      expect(children[0]!.controlRequests('initialize')).toHaveLength(1)
      expect(asked()).toEqual([])
      expect(adapter.remoteControlStatus()).toEqual({ state: 'off' })
      // Nothing it says changed.
      expect(changes()).toBe(0)
    }
  })

  it('a tool-less run never connects, and its answer is not the account availability', async () => {
    const { adapter, completed, waitFor, asked } = setup(turnAfter({ remote_control_available: false }))
    adapter.setRemoteControl(true)
    await adapter.start(cfg({ tools: 'none' }), msg('hi'))
    await waitFor(() => completed() === 1)
    expect(asked()).toEqual([])
    // Safe mode's answer says nothing of the account.
    expect(adapter.remoteControlStatus()).toEqual({ state: 'on' })
    // Set on again while it runs: still nothing.
    adapter.setRemoteControl(true)
    expect(asked()).toEqual([])
  })

  it('an account without it sends nothing and reads as unavailable, with why', async () => {
    const { adapter, completed, waitFor, asked, changes } = setup(turnAfter({ remote_control_available: false }))
    adapter.setRemoteControl(true)
    expect(changes()).toBe(1)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1)
    expect(asked()).toEqual([])
    expect(adapter.remoteControlStatus()).toEqual({ state: 'unavailable', reason: REMOTE_CONTROL_UNAVAILABLE })
    expect(changes()).toBe(2)
    // Set on again: the child said it has none, so it is still not asked, and nothing it says changed.
    adapter.setRemoteControl(true)
    expect(asked()).toEqual([])
    expect(changes()).toBe(2)
    adapter.setRemoteControl(false)
    expect(adapter.remoteControlStatus()).toEqual({ state: 'off' })
    expect(changes()).toBe(3)
  })

  it('a CLI whose initialize does not mention it is asked when on, and never asked to turn off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { adapter, completed, waitFor, asked } = setup(turnAfter({}), 'refuse')
      adapter.setRemoteControl(true)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => completed() === 1)
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      expect(asked()).toEqual([{ subtype: 'remote_control', enabled: true, name: 'Fix login' }])
      adapter.setRemoteControl(false)
      expect(asked()).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('turning it off disconnects every live session; on again reconnects it', async () => {
    const { adapter, completed, waitFor, asked } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1 && asked().length === 1)

    adapter.setRemoteControl(false)
    expect(asked().at(-1)).toEqual({ subtype: 'remote_control', enabled: false })
    expect(adapter.remoteControlStatus()).toEqual({ state: 'off' })
    // Off again: nothing more to turn off.
    adapter.setRemoteControl(false)
    expect(asked()).toHaveLength(2)

    adapter.setRemoteControl(true)
    expect(asked().at(-1)).toEqual({ subtype: 'remote_control', enabled: true, name: 'Fix login' })
    // On again: it is already on.
    adapter.setRemoteControl(true)
    expect(asked()).toHaveLength(3)
  })

  it('turning it on connects a live session started with it off, and the next child of the run starts with it', async () => {
    const { adapter, children, completed, waitFor, asked } = setup(AVAILABLE)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1)
    expect(asked()).toEqual([])
    adapter.setRemoteControl(true)
    expect(asked()).toEqual([{ subtype: 'remote_control', enabled: true, name: 'Fix login' }])

    // Its child exits while idle; the run's next child connects on its own.
    children[0]!.die(0)
    await waitFor(() => remoteOf(adapter) === undefined)
    await adapter.send('run-1', msg('again'))
    await waitFor(() => children.length === 2 && asked(children[1]!).length === 1)
    expect(asked(children[1]!)).toEqual([{ subtype: 'remote_control', enabled: true, name: 'Fix login' }])
  })

  it('a refusal is logged and shown as the status error, never failing the run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { adapter, events, completed, waitFor } = setup(AVAILABLE, 'refuse')
      adapter.setRemoteControl(true)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => completed() === 1)
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      const why = 'Claude Code could not turn Remote Control on: Remote Control initialization failed'
      expect(adapter.remoteControlStatus()).toEqual({ state: 'error', reason: why })
      expect(warn).toHaveBeenCalledWith(`[orbit] claude run run-1: ${why}`)
      expect(events.map((x) => x.e.type)).not.toContain('run.failed')
      // A new setting clears the error, and asks again (its state unknown since the failure); refused again, it reads so.
      adapter.setRemoteControl(true)
      expect(adapter.remoteControlStatus()).toEqual({ state: 'on' })
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('a turn-off the CLI refuses reads as an error while off, and the next turn-off asks again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { adapter, children, waitFor, asked } = setup(AVAILABLE)
      adapter.setRemoteControl(true)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => asked().length === 1)
      children[0]!.remoteControl = 'refuse'
      adapter.setRemoteControl(false)
      // The session may still be reachable from the phone, so off does not read off.
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      expect(adapter.remoteControlStatus()).toEqual({ state: 'error', reason: 'Claude Code could not turn Remote Control off: Remote Control initialization failed' })
      children[0]!.remoteControl = 'ack'
      adapter.setRemoteControl(false)
      expect(asked().slice(1)).toEqual([
        { subtype: 'remote_control', enabled: false },
        { subtype: 'remote_control', enabled: false },
      ])
      expect(adapter.remoteControlStatus()).toEqual({ state: 'off' })
    } finally {
      warn.mockRestore()
    }
  })

  it('a turn-on that goes unanswered but connects later is turned off with the setting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { adapter, children, waitFor, asked } = setup(AVAILABLE, 'ignore', { controlTimeoutMs: 20 })
      adapter.setRemoteControl(true)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      expect(adapter.remoteControlStatus()).toEqual({ state: 'error', reason: 'Claude Code could not turn Remote Control on: claude did not acknowledge remote_control within 20ms' })
      expect(remoteOf(adapter)?.on).toBeNull()
      // The CLI connects after all.
      children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' })
      await waitFor(() => remoteOf(adapter)?.on === true)
      adapter.setRemoteControl(false)
      expect(asked().at(-1)).toEqual({ subtype: 'remote_control', enabled: false })
      // Unanswered too: it may still be reachable, so off reads as the error.
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
    } finally {
      warn.mockRestore()
    }
  })

  it('a bridge that fails reads as the status error until a session turns it on again', async () => {
    const { adapter, children, waitFor, asked, changes } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => asked().length === 1)
    const before = changes()
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'failed', detail: 'token expired', session_id: 'fake' })
    await waitFor(() => adapter.remoteControlStatus().state === 'error')
    expect(adapter.remoteControlStatus()).toEqual({ state: 'error', reason: 'Remote Control lost its connection: token expired' })
    expect(changes()).toBe(before + 1)
  })

  it('a session the CLI connected on its own while the setting is off is turned off at once; the line is no turn activity', async () => {
    const { adapter, children, events, completed, waitFor, asked, changes } = setup(AVAILABLE)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1)
    const before = events.length
    // As the CLI's own remoteControlAtStartup connects it.
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' })
    await waitFor(() => asked().length === 1)
    expect(asked()).toEqual([{ subtype: 'remote_control', enabled: false }])
    expect(remoteOf(adapter)?.on).toBe(false)
    // It starts no turn, says nothing in the thread, and the status still reads off.
    expect(events.slice(before)).toEqual([])
    expect(adapter.remoteControlStatus()).toEqual({ state: 'off' })
    expect(changes()).toBe(0)
    // Off again: already off.
    adapter.setRemoteControl(false)
    expect(asked()).toHaveLength(1)
  })

  it('a tool-less run the CLI connected on its own is turned off, though the setting is on', async () => {
    const { adapter, children, completed, waitFor, asked } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg({ tools: 'none' }), msg('hi'))
    await waitFor(() => completed() === 1)
    expect(asked()).toEqual([])
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' })
    await waitFor(() => asked().length === 1)
    expect(asked()).toEqual([{ subtype: 'remote_control', enabled: false }])
  })

  it('a CLI that connects on its own before its initialize is answered is turned off once it is', async () => {
    const { adapter, completed, waitFor, asked } = setup(AVAILABLE, 'ack', {}, [{ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' }])
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1 && asked().length === 1)
    expect(asked()).toEqual([{ subtype: 'remote_control', enabled: false }])
  })

  it("a bridge that connects again after it failed clears that session's failure", async () => {
    const { adapter, children, waitFor, asked } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => asked().length === 1)
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'failed', detail: 'network down', session_id: 'fake' })
    await waitFor(() => adapter.remoteControlStatus().state === 'error')
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' })
    await waitFor(() => adapter.remoteControlStatus().state === 'on')
    // Connected and wanted: nothing more is asked.
    expect(asked()).toHaveLength(1)
  })

  it("one session's failure stays the status while another connects, and goes when its child ends", async () => {
    const { adapter, children, completed, waitFor, asked, changes } = setup(AVAILABLE)
    adapter.setRemoteControl(true)
    await adapter.start(cfg(), msg('hi'))
    await waitFor(() => completed() === 1 && asked().length === 1)
    children[0]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'failed', detail: 'token expired', session_id: 'fake' })
    const failed = { state: 'error', reason: 'Remote Control lost its connection: token expired' }
    await waitFor(() => adapter.remoteControlStatus().state === 'error')

    // A second run turns it on fine: the first one's failure still stands.
    await adapter.start(cfg({ runId: 'run-2' }), msg('hi'))
    await waitFor(() => completed('run-2') === 1 && children.length === 2 && remoteOf(adapter, 'run-2')?.on === true)
    await waitFor(() => asked(children[1]!).length === 1)
    expect(adapter.remoteControlStatus()).toEqual(failed)

    // The failed child ends (idle): its failure goes with it, and the status says so once.
    const before = changes()
    children[0]!.die(0)
    await waitFor(() => remoteOf(adapter) === undefined)
    expect(adapter.remoteControlStatus()).toEqual({ state: 'on' })
    expect(changes()).toBe(before + 1)
  })

  it('reads unavailable over a turn-on that failed, and error for a turn-off that failed whatever the availability', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Each child replays these lines: the first run's initialize has Remote Control, the later ones' do not.
      const lines = turnAfter({ remote_control_available: true })
      const { adapter, children, completed, waitFor, asked } = setup(lines, 'refuse')
      adapter.setRemoteControl(true)
      await adapter.start(cfg(), msg('hi'))
      await waitFor(() => completed() === 1 && adapter.remoteControlStatus().state === 'error')

      lines.splice(0, lines.length, ...turnAfter({ remote_control_available: false }))
      await adapter.start(cfg({ runId: 'run-2' }), msg('hi'))
      await waitFor(() => completed('run-2') === 1)
      // The account has none: that, not the first run's failed turn-on, is what the status says.
      await waitFor(() => adapter.remoteControlStatus().state === 'unavailable')
      expect(adapter.remoteControlStatus()).toEqual({ state: 'unavailable', reason: REMOTE_CONTROL_UNAVAILABLE })

      // A tool-less run the CLI connected on its own refuses the turn-off: it may still be reachable, so error.
      await adapter.start(cfg({ runId: 'run-3', tools: 'none' }), msg('hi'))
      await waitFor(() => completed('run-3') === 1)
      children[2]!.emitLine({ type: 'system', subtype: 'bridge_state', state: 'connected', session_id: 'fake' })
      await waitFor(() => asked(children[2]!).length === 1)
      await waitFor(() => adapter.remoteControlStatus().state === 'error')
      expect(adapter.remoteControlStatus()).toEqual({ state: 'error', reason: 'Claude Code could not turn Remote Control off: Remote Control initialization failed' })
    } finally {
      warn.mockRestore()
    }
  })
})
