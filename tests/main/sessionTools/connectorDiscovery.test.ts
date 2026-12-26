import { StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openDb } from '../../../src/main/store/db'
import { setSetting } from '../../../src/main/store/settings'
import { createRun } from '../../../src/main/store/runs'
import { recordTrackerRefusal, saveTrackerPolicy } from '../../../src/main/tickets/policy'
import { discoverConnectors, type ConnectorSource } from '../../../src/main/sessionTools/connectorDiscovery'
import { answerMcp, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { findCapabilities } from '../../../src/shared/capabilities'

let db: ReturnType<typeof openDb>
let parent: string
let child: string
beforeEach(() => {
  db = openDb(':memory:')
  const input = { folder: '/fixture', instruction: 'task', permissionProfile: 'auto', model: 'fixture', effort: null } as const
  parent = createRun(db, { ...input, provider: 'codex', nativeRef: 'parent' }).id
  child = createRun(db, { ...input, provider: 'claude', nativeRef: 'child', parentRef: 'codex:parent' }).id
})
afterEach(() => db.close())

it('distinguishes an exact operation from app availability and checks only the current provider', async () => {
  const source = vi.fn<ConnectorSource>(async (_, provider) => provider === 'codex'
    ? [{ name: 'Demo', enabled: true, callable: true }] : [{ name: 'Demo', enabled: true, tools: ['read_record'] }])
  const args = { service: 'Demo', operation: 'read_record' }
  const lookup = async (id: string) => JSON.parse(await discoverConnectors(db, id, args, source)).matches[0]
  expect(await lookup(parent)).toMatchObject({ anyToolCallable: true, operation: 'unverified', access: 'unverified' })
  expect(await lookup(child)).toMatchObject({ anyToolCallable: null, operation: 'listed', access: 'unverified' })
  source.mockResolvedValueOnce([{ name: 'Demo', enabled: false, tools: ['read_record'] }])
  expect(await lookup(child)).toMatchObject({ enabled: false, operation: 'unverified' })
  source.mockRejectedValueOnce(new Error('private-token'))
  expect(await lookup(child)).toMatchObject({ observed: false, enabled: null, access: 'unverified' })
  expect(source.mock.calls).toEqual([[parent, 'codex'], [child, 'claude'], [child, 'claude'], [child, 'claude']])
})

it('routes an incomplete inventory to permitted verification without treating a hint as a verdict', async () => {
  const source = vi.fn<ConnectorSource>(async () => [{ name: 'Linear', enabled: true, callable: true }])
  const query = { service: 'Linear', operation: 'linear.CreateProject' }
  const lookup = async () => JSON.parse(await discoverConnectors(db, parent, query, source))
  const app = await lookup()
  expect(app.matches[0]).toMatchObject({ evidence: 'service', operation: 'unverified', access: 'unverified' })
  expect(app.note).toContain('neither permission nor refusal')
  expect(app.note).toContain('tool search')
  expect(app.note).toContain('read-only')
  expect(app.note).toContain('never retry')
  source.mockResolvedValueOnce([{ name: 'Linear', enabled: true, tools: ['list_projects'] }])
  expect((await lookup()).matches[0]).toMatchObject({ evidence: 'tools', operation: 'unverified' })
  source.mockResolvedValueOnce([{ name: 'Linear' }, { name: 'Linear' }])
  expect((await lookup()).matches[0]).toMatchObject({ evidence: 'ambiguous', enabled: null })
  source.mockResolvedValueOnce(undefined)
  expect((await lookup()).matches[0]).toMatchObject({ evidence: 'none', observed: false })
  source.mockResolvedValueOnce([{ name: 'Linear', needsAuth: true }])
  const setup = await lookup()
  expect(setup.matches[0].access).toBe('setup')
  expect(setup.note).not.toContain('read-only')
  recordTrackerRefusal(db, 'codex', 'parent')
  const denied = await lookup()
  expect(denied.matches).toEqual([])
  expect(denied.access).toBe('denied')
  expect(denied.note).not.toContain('tool search')
  expect(source).toHaveBeenCalledTimes(5)
})

it('keeps labels, account details and tools private, bounds pages and treats duplicates as ambiguous', async () => {
  const names = ['Zoom', 'Gmail', 'Private Account', 'Notion', 'Slack', 'Figma', 'Google Drive', 'Gmail']
  const source = async () => names.map(name => ({ name, enabled: true, tools: ['internal_tool'] }))
  const list = async (page: number) => {
    const result = await discoverConnectors(db, parent, { service: '*', page }, source)
    expect(result).not.toMatch(/Private|internal_tool|parent|fixture/)
    return JSON.parse(result)
  }
  const page = await list(1)
  expect(page.nextPage).toBe(2)
  expect(page.matches.map((m: { service: string }) => m.service)).toEqual(['Figma', 'Gmail', 'Google Drive', 'Notion', 'Slack'])
  expect(page.matches[1].enabled).toBeNull()
  expect((await list(2)).matches).toEqual([expect.objectContaining({ service: 'Zoom' })])
  expect(await discoverConnectors(db, parent, { service: 'Private Account' }, source)).not.toContain('Private')
})

it('stops a known tracker before loading custom project labels', async () => {
  recordTrackerRefusal(db, 'codex', 'parent')
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  const source = vi.fn<ConnectorSource>()
  try {
    expect(JSON.parse(await discoverConnectors(db, child, { service: 'Linear' }, source)).access).toBe('denied')
    expect(JSON.parse(await discoverConnectors(db, child, { service: 'Notion', operation: 'update_page' }, source)).access).toBe('denied')
    expect(reads.mock.calls.flat()).not.toContain('global')
    expect(source).not.toHaveBeenCalled()
  } finally {
    reads.mockRestore()
  }
})

it('honors an inherited refusal before and during a lookup without suggesting another route', async () => {
  const source = vi.fn<ConnectorSource>(async () => {
    recordTrackerRefusal(db, 'codex', 'parent')
    return [{ name: 'Linear', enabled: true }]
  })
  for (const id of [child, parent, child]) {
    const answer = JSON.parse(await discoverConnectors(db, id, { service: 'Linear' }, source))
    expect(answer).toMatchObject({ matches: [], access: 'denied', note: expect.stringContaining('stop the tracker operation') })
  }
  for (const service of ['work-linear', 'Linear MCP', 'Jira (EU)']) {
    const result = await discoverConnectors(db, child, { service, operation: 'create_issue' }, source)
    expect(JSON.parse(result)).toMatchObject({ access: 'denied', matches: [] })
  }
  expect(source).toHaveBeenCalledTimes(1)
  saveTrackerPolicy(db, { folder: '/fixture' }, { rules: {}, destination: { kind: 'Other', name: 'Demo Board' } })
  db.prepare("UPDATE runs SET folder = '/scratch' WHERE id = ?").run(child)
  for (const [service, operation] of [['Asana', 'create_task'], ['demo-board', 'add_record'], ['Custom', 'create_ticket']]) {
    expect(JSON.parse(await discoverConnectors(db, child, { service, operation }, source)).access).toBe('denied')
  }
  expect(source).toHaveBeenCalledTimes(1)
  setSetting(db, 'tickets.mode', 'automatic')
  expect(JSON.parse(await discoverConnectors(db, child, { service: 'demo-board', operation: 'add_record' }, source)).access).toBe('denied')
  expect(source).toHaveBeenCalledTimes(1)
  for (const operation of ['list_branches', 'list_pull_request_review_comments', 'add_comment_to_pending_review', 'pull_request.add_comment', 'pull_request__add_comment']) {
    const code = await discoverConnectors(db, child, { service: 'GitHub', operation }, async () => [
      { name: 'GitHub', tools: [operation] },
    ])
    expect(JSON.parse(code).matches[0].operation).toBe('listed')
  }
  const other = await discoverConnectors(db, child, { service: 'Demo EU' }, async () => [{ name: 'Demo EU' }])
  expect(JSON.parse(other).trackerRestriction).toContain('stop the tracker operation')
})

it('withholds tracker hints when a cycle prevents checking the whole ancestry', async () => {
  db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run('claude:child', parent)
  const source = vi.fn<ConnectorSource>(async () => [{ name: 'Linear' }, { name: 'Gmail' }])
  const answer = await discoverConnectors(db, child, { service: 'Linear' }, source)
  expect(JSON.parse(answer)).toMatchObject({ matches: [], access: 'unverified', note: expect.stringContaining('Cannot verify') })
  expect(source).not.toHaveBeenCalled()
  const list = JSON.parse(await discoverConnectors(db, child, { service: '*' }, source))
  expect(list.matches).toEqual([expect.objectContaining({ service: 'Gmail' })])
  expect(list.trackerRestriction).toContain('Cannot verify')
})

it('stops before the second identity read on cancellation', async () => {
  const stop = new AbortController()
  const cancelled = new Error('Lookup cancelled')
  const result = discoverConnectors(db, parent, { service: 'Demo' }, async () => {
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run('changed', parent)
    stop.abort(cancelled)
    return []
  }, stop.signal)
  await expect(result).rejects.toBe(cancelled)
})

it('rejects a change of run identity while awaiting provider metadata', async () => {
  await expect(discoverConnectors(db, parent, { service: 'Demo' }, async () => {
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run('other', parent)
    return [{ name: 'Demo' }]
  })).rejects.toThrow('Session changed')
})

it('keeps discovery at the front with no extra startup text or reads as inventories grow', async () => {
  const noop = async () => ''
  const instructions = new Set<string>()
  for (const count of [10, 100, 1000]) {
    const hints = Array.from({ length: count }, (_, i) => ({ name: 'Demo ' + i }))
    const source = vi.fn(async () => hints)
    const handlers: SessionToolHandlers = {
      start: noop, send: noop, wait: noop, list: noop, read: noop, notify: noop, cost: noop,
      capabilities: (id, args) => discoverConnectors(db, id, args, source),
    }
    const call = (method: string, params = {}) => answerMcp(parent, { method, id: 1, params }, handlers, 'test')
    const init = await call('initialize') as { result: { instructions: string } }
    instructions.add(init.result.instructions)
    expect(init.result.instructions.slice(0, 100)).toContain('orbit_capabilities')
    expect(init.result.instructions.length).toBeLessThanOrEqual(2048)
    await call('tools/list')
    expect(source).not.toHaveBeenCalled()
    await call('tools/call', { name: 'orbit_capabilities', arguments: { service: 'Demo 1' } })
    expect(source).toHaveBeenCalledTimes(1)
  }
  expect(instructions.size).toBe(1)
  expect(findCapabilities('create a ticket')[0]?.id).toBe('connectors')
  expect(findCapabilities('weekly reporting')[0]?.id).toBe('managed-schedule')
  expect(findCapabilities('native reminders')[0]?.id).toBe('set_reminder')
  expect(findCapabilities('create a Linear issue')[0]?.id).toBe('connectors')
})
