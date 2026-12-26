import { describe, expect, it, vi } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun, setRunStatus } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { effectiveTrackerPolicy, runTrackerGuidance } from '../../../src/main/tickets/policy'
import { answerMcp, LOCAL_TOOL_NAMES, PREFERENCES_TOOL, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { preferenceRequest } from '../../../src/main/sessionTools/preferences'
import { parseDelegation } from '../../../src/shared/delegation'
import { parseShiftSettings } from '../../../src/shared/shifts'
import { parseSchedule } from '../../../src/shared/schedule'

function setup(db: ReturnType<typeof openDb>) {
  const base = { provider: 'codex', folder: '/workspace', model: 'fixture', instruction: 'test', permissionProfile: 'auto', effort: null } as const
  const lead = createRun(db, { ...base, nativeRef: 'lead' })
  const child = createRun(db, { ...base, nativeRef: 'worker', parentRef: 'codex:lead' })
  setRunStatus(db, lead.id, 'running')
  appendEvent(db, lead.id, { type: 'message', role: 'user', text: 'Change preferences', composerRequest: 'Change preferences', final: true })
  appendEvent(db, lead.id, { type: 'turn.started' })
  const changed = vi.fn()
  const confirm = vi.fn(async (_detail: string) => true)
  const live = vi.fn(() => true)
  const request = preferenceRequest(db, live, { confirm, changed })
  return { id: lead.id, child, confirm, changed, live, request }
}

describe('reviewing preferences in a session', () => {
  it('routes the bound tool, shows requested changes before writing and preserves unrelated preferences and grants', async () => {
    using db = openDb(':memory:')
    const { id, confirm, changed, request } = setup(db)
    const custom = { ...parseDelegation(null), limits: { concurrent: 1, total: 2, followUps: 1 } }
    setSetting(db, 'delegation', JSON.stringify(custom))
    const grants = effectiveTrackerPolicy(db, '/workspace', null).rules
    confirm.mockImplementation(async detail => {
      expect(detail).toContain('Ticket completion → Close once verified')
      expect(detail).toContain('Delegation → Balanced')
      expect(detail).toContain('All sessions can create, update, comment on, complete and delete tickets')
      expect(detail).toContain('share conversation content')
      expect(getSetting(db, 'tickets.completion')).toBeNull()
      expect(changed).not.toHaveBeenCalled()
      return true
    })
    const args = { delegation: 'balanced', crossProvider: 'off', tasks: 'suggests', tickets: 'automatic',
      completion: 'verified', finished: 'on', blocked: 'off', approval: 'on', replies: 'off', newSessions: 'stay' }
    const tools = { preferences: request } as SessionToolHandlers
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: PREFERENCES_TOOL, arguments: args } }
    expect(await answerMcp(id, message, tools, '1')).toMatchObject({ result: { content: [{ text: expect.stringContaining('Saved') }] } })
    expect(LOCAL_TOOL_NAMES).not.toContain(PREFERENCES_TOOL)
    expect(parseDelegation(getSetting(db, 'delegation'))).toEqual({ ...custom, strategy: 'balanced', crossProvider: false })
    expect(effectiveTrackerPolicy(db, '/workspace', null).rules).toEqual(grants)
    expect(runTrackerGuidance(db, id)).toContain('Leave partial work open')
    expect(getSetting(db, 'foryou.mode')).toBe('suggests')
    expect(getSetting(db, 'composer.openStarted')).toBe('stay')
    expect(getSetting(db, 'notices.finished')).toBe('on')
    expect(getSetting(db, 'notices.blocked')).toBe('off')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed.mock.calls[0]![0]).toHaveLength(9)
    await expect(request(id, args)).resolves.toContain('already saved')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('validates schedules and shows unattended starts, preserving the shift model', async () => {
    using db = openDb(':memory:')
    const { request, id, confirm } = setup(db)
    setSetting(db, 'shifts', JSON.stringify({ ...parseShiftSettings(null), model: 'sample', nightDays: [] }))
    await request(id, { workDays: [3, 2], workStart: '10:00', workEnd: '18:30', timeZone: 'America/Chicago', nightDays: [4], nightTime: '23:00', keepAwake: false })
    expect(confirm.mock.calls[0]![0]).toContain('Queued Night shift work can run unattended.')
    expect(parseShiftSettings(getSetting(db, 'shifts'))).toMatchObject({ model: 'sample', nightDays: [4], nightTime: '23:00', keepAwake: false })
    expect(parseSchedule(getSetting(db, 'schedule'))).toEqual({ days: [2, 3], start: '10:00', end: '18:30', timeZone: 'America/Chicago' })
    await request(id, { nightDays: [] })
    expect(parseShiftSettings(getSetting(db, 'shifts')).nightDays).toEqual([])
  })

  it('rejects unsupported keys, invalid choices, unsafe schedules and children before review', async () => {
    using db = openDb(':memory:')
    const { request, id, child, confirm } = setup(db)
    for (const args of [{}, { allow: 'all' }, { completion: 'deny' }, { crossProvider: true }, { workStart: '20:00' },
      { workEnd: '21:00' }, { timeZone: 'unknown' }, { nightTime: '99:00' }, { nightDays: [5, 5] },
      { nightDays: ['2'] }, { keepAwake: 'false' }, { delegation: '__proto__' }, { tickets: 'off', completion: 'verified' },
      { 'claude.approval_hook': 'on' }, { constructor: 'x' }]) {
      await expect(request(id, args)).rejects.toThrow()
    }
    await expect(request(child.id, { replies: 'off' })).rejects.toThrow('top-level')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('cancels, rechecks liveness and rejects concurrent edits without a partial write', async () => {
    using db = openDb(':memory:')
    const { request, id, confirm, live, changed } = setup(db)
    const args = { tickets: 'requested', completion: 'verified' }
    confirm.mockResolvedValueOnce(false)
    await expect(request(id, args)).resolves.toContain('Canceled')
    const abort = new AbortController()
    confirm.mockImplementationOnce(async () => { abort.abort(); return true })
    await expect(request(id, args, abort.signal)).rejects.toThrow()
    confirm.mockImplementationOnce(async () => { setSetting(db, 'tickets.mode', 'off'); return true })
    await expect(request(id, args)).rejects.toThrow('changed during review')
    expect(getSetting(db, 'tickets.mode')).toBe('off')
    confirm.mockImplementationOnce(async () => { live.mockReturnValue(false); return true })
    await expect(request(id, args)).rejects.toThrow('active')
    expect(getSetting(db, 'tickets.completion')).toBeNull()
    expect(changed).not.toHaveBeenCalled()
  })

  it('cannot apply a previous turn’s proposal or ask again on a turn the user did not start', async () => {
    using db = openDb(':memory:')
    const { request, id, confirm, changed } = setup(db)
    confirm.mockImplementationOnce(async () => {
      appendEvent(db, id, { type: 'turn.completed' })
      appendEvent(db, id, { type: 'turn.started' })
      return true
    })
    await expect(request(id, { finished: 'on' })).rejects.toThrow('Mac composer')
    await expect(request(id, { finished: 'on' })).rejects.toThrow('Mac composer')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(changed).not.toHaveBeenCalled()
  })

  it('only applies a reviewed provider hook on its own through the dedicated hook service', async () => {
    using db = openDb(':memory:')
    const { id, live, confirm, changed } = setup(db)
    const outsideApprovals = vi.fn(async () => 'Installed')
    const request = preferenceRequest(db, live, { confirm, changed, outsideApprovals })
    await expect(request(id, { outsideApprovals: 'codex-on', tickets: 'ask' })).rejects.toThrow()
    await expect(request(id, { outsideApprovals: 'other-on' })).rejects.toThrow()
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockResolvedValueOnce(false)
    await expect(request(id, { outsideApprovals: 'claude-off' })).resolves.toContain('Canceled')
    expect(outsideApprovals).not.toHaveBeenCalled()
    await expect(request(id, { outsideApprovals: 'codex-on' })).resolves.toBe('Installed')
    expect(confirm.mock.calls[1]![0]).toContain('Install the Orbit approval hook in Codex settings')
    expect(outsideApprovals).toHaveBeenCalledExactlyOnceWith('codex', true)
    expect(changed).not.toHaveBeenCalled()
  })

  it('rolls back the whole set when a later write fails', async () => {
    using db = openDb(':memory:')
    const { request, id, changed } = setup(db)
    db.exec("CREATE TRIGGER reject_test BEFORE INSERT ON settings WHEN NEW.key='notices.finished' BEGIN SELECT RAISE(ABORT, 'test failure'); END")
    await expect(request(id, { tickets: 'ask', finished: 'on' })).rejects.toThrow('test failure')
    expect(getSetting(db, 'tickets.mode')).toBeNull()
    expect(changed).not.toHaveBeenCalled()
  })
})
