import { StatementSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CAPABILITIES, CAPABILITY_VERSION, capabilityVersion, findCapabilities } from '../../../src/shared/capabilities'
import { CLI_PROVIDERS } from '../../../src/shared/types'
import { discoveryAnswer, sessionCapabilities, type DiscoverySources } from '../../../src/main/sessionTools/capabilities'
import { answerMcp, exposedToolNames, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { recordTrackerRefusal } from '../../../src/main/tickets/policy'

const unexpected = vi.fn(async (): Promise<never> => { throw new Error('unexpected action') })
const handlers: SessionToolHandlers = {
  start: unexpected, send: unexpected, wait: unexpected, read: unexpected, list: unexpected, cost: unexpected, notify: unexpected,
  trackerPolicy: () => { throw new Error('unexpected policy text') }, projectApproval: unexpected, preferences: unexpected,
  draft: unexpected, managed: unexpected, reminder: unexpected, update: unexpected, capabilities: unexpected,
}

const exposed = exposedToolNames(handlers)
afterEach(() => {
  expect(unexpected).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

describe('capability registry', () => {
  it('covers every callable tool exactly once and only links to known entries', () => {
    const ids = CAPABILITIES.map(c => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(CAPABILITIES.filter(c => c.owner === 'Orbit tool').map(c => c.id).sort()).toEqual([...exposed].sort())
    for (const entry of CAPABILITIES) {
      expect(entry.revision).toBeGreaterThan(0)
      expect(findCapabilities(entry.title)[0]?.id).toBe(entry.id)
      for (const related of entry.related) expect(ids).toContain(related)
    }
    expect(capabilityVersion(CAPABILITIES.slice(1))).not.toBe(CAPABILITY_VERSION)
    expect(capabilityVersion(CAPABILITIES.map((c, i) => i ? c : { ...c, revision: c.revision + 1 }))).not.toBe(CAPABILITY_VERSION)
  })

  it.each([
    ['live MCP progress', 'live-mcp-progress'], ['conversation style', 'conversation-style'], ['open terminal', 'session-terminal'], ['pair iPhone', 'pair-iphone'],
    ['mobile Linear badge', 'iphone-ticket-badges'],
    ['run a shift', 'shifts'], ['release notes', 'release-notes'], ['voice', 'voice'], ['approval hooks', 'session-approvals'],
    ['group agent cards', 'agent-groups'], ['Plan your day', 'day-plan'], ['day composer', 'day-plan'], ['sync calendar', 'calendar-agent'], ['Link related work', 'linked-work'],
    ['automatically mark successful runs as done', 'managed-auto-done'],
    ['inline link previews', 'linked-work'],
    ['failed agent run', 'managed-failure'], ['previous reports', 'managed-history'], ['weekly checks', 'managed-schedule'], ['linked work', 'linear-projects'],
    ['new parent session', 'start_parent_session'], ['remind me', 'set_reminder'], ['send a notification', 'notify'], ['quiet Slack checks', 'managed-slack'],
    ['link a session to a Linear issue', 'linear-projects'], ['tracker operations', 'connectors'],
    ['create a Linear project', 'connectors'], ['update Linear projects', 'connectors'],
    ['browse Linear projects', 'linear-projects'], ['create a Linear issue', 'connectors'], ['complete a Linear ticket', 'connectors'], ['close a Jira issue', 'connectors'],
  ])('ranks %s by purpose', (topic, id) => {
    expect(findCapabilities(topic)[0]?.id).toBe(id)
  })

  it('finds the on-demand dot briefing in Tasks without claiming a connected dot or a callable tool', () => {
    const scope = { provider: 'codex' as const, exposed }
    const id = 'dot-briefing'
    expect(findCapabilities('Brief me with Bluebird')[0]).toMatchObject({ id, destination: 'tasks' })
    expect(discoveryAnswer({ topic: 'ChatGPT dot briefing' }, scope).matches[0]).toMatchObject({
      id, owner: 'Orbit', supported: true, exposure: 'built-in', access: 'unverified', approval: 'review',
      purpose: expect.stringContaining('Preview shows the exact message with source links'),
      guidance: expect.stringMatching(/connected ChatGPT dot.*Tasks → Brief me.*Send.*existing conversation/),
      limitation: expect.stringContaining('independent of the update batches'),
      related: ['experimental'],
    })
    expect(discoveryAnswer({ id, available: true }, scope).matches).toEqual([])
  })

  it('limits live MCP progress to supported adapters without claiming a particular tool is reporting', () => {
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      const answer = discoveryAnswer({ id: 'live-mcp-progress' }, { provider, exposed })
      expect(answer.matches[0]).toMatchObject({ supported: provider !== 'gemini', access: 'unverified', approval: 'none' })
    }
  })

  it.each(['create_linear_ticket', 'complete_linear_ticket'])('reports retired capability %s as unknown even with a cached binding', (id) => {
    const evidence = vi.fn()
    const scope = { provider: 'codex' as const, exposed: [...exposed, id], evidence }
    expect(discoveryAnswer({ id, topic: 'Linear', alternatives: true }, scope)).toMatchObject({
      matches: [], note: 'Unknown or removed feature. Search by topic.',
    })
    expect(discoveryAnswer({ topic: 'native Linear reporting', alternatives: true }, scope).matches)
      .not.toContainEqual(expect.objectContaining({ id }))
    expect(evidence).not.toHaveBeenCalledWith(id)
  })

  it.each(CLI_PROVIDERS)('resolves only relevant evidence and distinguishes unbound tools for %s', (provider) => {
    const evidence = vi.fn()
    const scope = { provider, exposed, evidence }
    for (let i = 0; i < 10; i++) expect(discoveryAnswer({ id: 'notify' }, scope).matches[0]).toMatchObject({
      supported: true, exposure: 'listed', access: 'available', approval: 'scope',
    })
    expect(evidence.mock.calls).toEqual(Array.from({ length: 10 }, () => ['notify']))
    expect(discoveryAnswer({ id: 'notify' }, { ...scope, exposed: [] }).matches[0]).toMatchObject({ exposure: 'absent', access: 'setup' })
    expect(evidence).toHaveBeenCalledTimes(10)
    expect(discoveryAnswer({ id: 'session-approvals' }, scope).matches[0]?.supported).toBe(provider === 'claude' || provider === 'codex')
    expect(discoveryAnswer({ id: 'chrome' }, scope).matches[0]?.supported).toBe(provider === 'claude' || provider === 'codex')
    expect(discoveryAnswer({ id: 'browser' }, scope).matches[0]?.access).toBe('unverified')
    expect(discoveryAnswer({ id: 'missing' }, scope)).toMatchObject({ matches: [], note: expect.stringContaining('removed') })
    expect(discoveryAnswer({ id: 'notify', alternatives: true }, scope).matches.map(m => m.id)).toEqual(['notify', 'set_reminder'])
    expect(discoveryAnswer({ available: true }, scope).matches).toHaveLength(5)
    expect(discoveryAnswer({ available: true }, { provider, exposed: [] }).matches).toEqual([])
    expect(discoveryAnswer({ id: 'notify' }, { provider: 'dot', exposed: [] }).matches[0]?.supported).toBe(false)
  })

  it('calls discovery through MCP using the actual binding, without running another tool', async () => {
    const capabilities = vi.fn(async (_id: string, args: Record<string, unknown>, names: readonly string[]) =>
      JSON.stringify(discoveryAnswer(args, { provider: 'codex', exposed: names })))
    const result = await answerMcp('example', {
      method: 'tools/call', id: 8, params: { name: 'orbit_capabilities', arguments: { topic: 'reminder' } },
    }, { ...handlers, reminder: undefined, capabilities }, '0.0.1')
    expect(capabilities).toHaveBeenCalledTimes(1)
    expect(capabilities.mock.calls[0]![2]).not.toContain('set_reminder')
    expect(result).toMatchObject({ result: { content: [{ text: expect.stringContaining('"exposure":"absent"') }] } })
  })

  it('keeps bound top-level tools and delegation out of a restricted worker’s available results', () => {
    const db = openDb(':memory:')
    try {
      const opts = { provider: 'codex', folder: '/workspace', model: 'fixture', instruction: 'test', permissionProfile: 'auto', effort: null } as const
      const lead = createRun(db, { ...opts, nativeRef: 'lead' })
      const child = createRun(db, { ...opts, nativeRef: 'worker', parentRef: 'codex:lead' })
      db.prepare("INSERT INTO delegation_workers(run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(child.id, lead.id)
      for (const id of ['start_side_session', 'send_to_session', 'request_project_tracker_approval', 'request_orbit_preferences', 'request_orbit_restart']) {
        const matches = (run: string, available?: boolean) =>
          JSON.parse(sessionCapabilities(db, run, { id, available }, exposed, { updater: () => ({ staged: true }) })).matches
        expect(matches(child.id)[0]).toMatchObject({ id, exposure: 'listed', access: 'denied' })
        expect(matches(child.id, true)).toEqual([])
        expect(matches(lead.id, true)).toHaveLength(1)
      }
      const handoff = () => JSON.parse(sessionCapabilities(db, child.id, { id: 'start_parent_session' }, exposed, {})).matches[0]
      expect(handoff()).toMatchObject({ exposure: 'listed', approval: 'review', access: 'unverified' })
      db.prepare('INSERT INTO shift_items(id, task, folder, position, run_id) VALUES (?, ?, ?, ?, ?)')
        .run('sample-shift', 'Check the export', opts.folder, 0, lead.id)
      expect(handoff()).toMatchObject({ access: 'denied', guidance: expect.stringContaining('Shift') })
      const updater = vi.fn<NonNullable<DiscoverySources['updater']>>(() => undefined)
      for (const id of ['request_orbit_restart', 'check_orbit_update']) {
        expect(JSON.parse(sessionCapabilities(db, lead.id, { id, available: true }, exposed, { updater })).matches).toEqual([])
      }
      updater.mockReturnValue({ staged: false })
      expect(JSON.parse(sessionCapabilities(db, lead.id, { id: 'request_orbit_restart' }, exposed, { updater })).matches[0].access).toBe('setup')
      expect(updater).toHaveBeenCalledTimes(3)
      recordTrackerRefusal(db, 'codex', 'lead')
      const topic = JSON.parse(sessionCapabilities(db, child.id, { topic: 'create a Linear issue', alternatives: true }, exposed, {}))
      expect(topic.note).toContain('stop the tracker operation')
      for (const id of ['connectors', 'linear-projects']) {
        expect(topic.matches).not.toContainEqual(expect.objectContaining({ id }))
      }
      const linear = vi.fn(() => 'enabled' as const)
      const generic = JSON.parse(sessionCapabilities(db, child.id, { id: 'connectors', alternatives: true }, exposed, { linear }))
      expect(generic.note).toContain('stop the tracker operation')
      expect(generic.matches).not.toContainEqual(expect.objectContaining({ id: 'linear-projects' }))
      expect(linear).not.toHaveBeenCalled()
      const plugin = JSON.parse(sessionCapabilities(db, child.id, { id: 'linear-projects', alternatives: true }, exposed, {}))
      expect(plugin.note).toContain('stop the tracker operation')
      expect(plugin.matches).not.toContainEqual(expect.objectContaining({ id: 'linear-projects' }))
      expect(plugin.matches).not.toContainEqual(expect.objectContaining({ id: 'connectors' }))
      for (const query of ['set a reminder about a Jira ticket', 'set a reminder to buy concert tickets']) {
        const mixed = JSON.parse(sessionCapabilities(db, child.id, { topic: query }, exposed, {}))
        expect(mixed.matches).toContainEqual(expect.objectContaining({ id: 'set_reminder' }))
      }
      const exact = JSON.parse(sessionCapabilities(db, child.id, { id: 'set_reminder', topic: 'Linear' }, exposed, {}))
      expect(exact.matches[0].id).toBe('set_reminder')
      const close = JSON.parse(sessionCapabilities(db, child.id, { topic: 'close the issue' }, exposed, {}))
      expect(close.note).toContain('stop the tracker operation')
      expect(close.matches).not.toContainEqual(expect.objectContaining({ id: 'connectors' }))
      for (const id of ['create_linear_ticket', 'complete_linear_ticket']) {
        const removed = sessionCapabilities(db, child.id, { id }, exposed, {})
        expect(JSON.parse(removed)).toMatchObject({ matches: [], note: 'Unknown or removed feature. Search by topic.' })
      }
      const result = sessionCapabilities(db, child.id, { id: 'request_project_tracker_approval' }, exposed, {})
      expect(JSON.parse(result).matches[0]).toMatchObject({ access: 'denied', guidance: expect.stringContaining('Stop the tracker operation') })
    } finally {
      db.close()
    }
  })

  it('uses only caller metadata and relevant local state, honors denials, and never returns private identifiers', () => {
    const db = openDb(':memory:')
    try {
      const folder = '/private-project'
      const { id } = createRun(db, { provider: 'codex', folder, nativeRef: 'private-ref', model: 'private-model',
        instruction: 'private-text', permissionProfile: 'auto', effort: null })
      setSetting(db, 'codex.chrome', 'off')
      const linear = vi.fn<NonNullable<DiscoverySources['linear']>>(() => 'setup')
      const skillHint = vi.fn(() => true)
      const sites = vi.fn(() => undefined)
      const reads = vi.spyOn(StatementSync.prototype, 'get')
      const scans = vi.spyOn(StatementSync.prototype, 'all')
      const lookup = (key: string) => {
        const answer = sessionCapabilities(db, id, { id: key }, exposed, { linear, commands: { skillHint }, sites })
        expect(answer).not.toMatch(/private-|\/Users\/|secret|@|https?:\/\//)
        return JSON.parse(answer).matches[0]
      }
      for (let i = 0; i < 20; i++) expect(lookup('managed-history').access).toBe('unverified')
      expect(reads.mock.calls).toEqual(Array.from({ length: 20 }, () => [id]))
      expect(scans).not.toHaveBeenCalled()
      expect(linear).not.toHaveBeenCalled()
      expect(sites).not.toHaveBeenCalled()
      expect(skillHint).not.toHaveBeenCalled()
      const repair = 'request_managed_folder_repair'
      expect(lookup(repair)).toMatchObject({ access: 'setup', approval: 'review' })
      db.prepare('INSERT INTO managed_investigations (run_id, agent_id, token, scratch_id) VALUES (?, ?, ?, ?)')
        .run(id, 'private-agent', 'private-token', 'private-folder')
      reads.mockClear()
      expect(lookup(repair)).toMatchObject({ exposure: 'listed', access: 'unverified', approval: 'review' })
      expect(reads.mock.calls).toEqual([[id], [id]])
      expect(scans).not.toHaveBeenCalled()
      expect(lookup('chrome').access).toBe('denied')
      expect(lookup('site-pins')).toMatchObject({ approval: 'none', guidance: expect.stringContaining('⌘P') })
      expect(lookup('skills').access).toBe('unverified')
      expect(skillHint).toHaveBeenCalledWith(id, 'codex', folder)
      reads.mockClear()
      expect(lookup('linear-projects')).toMatchObject({ access: 'setup', guidance: expect.stringContaining('Settings → Plugins') })
      const setupReads = reads.mock.calls.slice()
      reads.mockClear()
      linear.mockReturnValue('enabled')
      expect(lookup('linear-projects')).toMatchObject({
        access: 'unverified', guidance: expect.stringContaining('Linear tab to verify the connection and account'),
        limitation: expect.stringContaining('For tracker operations, check this session’s provider tools'),
      })
      expect(reads.mock.calls).toEqual(setupReads)
      expect(scans).not.toHaveBeenCalled()
      expect(lookup('connectors')).toMatchObject({
        access: 'unverified', guidance: expect.stringContaining('this session’s provider tools and tool search'),
      })
      expect(sites).not.toHaveBeenCalled()
      linear.mockReturnValue('revoked')
      expect(lookup('linear-projects').access).toBe('denied')
      expect(lookup('tracker_permissions')).toMatchObject({
        access: 'available', approval: 'none', purpose: expect.stringContaining('optional Linear issue estimates'),
      })
      expect(lookup('tracker_permissions').purpose).toContain('matching existing projects')
      recordTrackerRefusal(db, 'codex', 'private-ref')
      expect(lookup('request_project_tracker_approval').access).toBe('denied')
      reads.mockClear()
      const approval = JSON.parse(sessionCapabilities(db, id, { topic: 'tracker approval' }, exposed, {}))
      expect(approval.matches).toContainEqual(expect.objectContaining({ id: 'request_project_tracker_approval', access: 'denied' }))
      expect(reads.mock.calls.filter(([key]: unknown[]) => key === 'codex:private-ref')).toHaveLength(1)
      expect(reads.mock.calls.flat()).not.toContain('global')
      expect(() => sessionCapabilities(db, 'unknown', {}, exposed, {})).toThrow(/No local/)
    } finally {
      db.close()
    }
  })
})
