// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionRefKey } from '../../../src/shared/board'
import type { TrackerPolicy } from '../../../src/shared/trackerPermissions'
import { NO_TOKENS } from '../../../src/main/cost/types'
import { addRecordUsage } from '../../../src/main/store/costs'
import { openDb } from '../../../src/main/store/db'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { createRun } from '../../../src/main/store/runs'
import { setScan, type SessionRef } from '../../../src/main/store/scans'
import { linearClient, type LinearIssue } from '../../../src/main/tickets/linear'
import { effectiveTrackerPolicy, parseTrackerPolicy, recordTrackerRefusal, saveTrackerPolicy, trackerGuidance } from '../../../src/main/tickets/policy'
import { createTrackerWriter } from '../../../src/main/tickets/writer'
import { answerMcp } from '../../../src/main/sessionTools/mcp'

const FOLDER = '/sample/project'
const scope = { folder: FOLDER }
const OWN = { provider: 'claude', nativeRef: 'sample-parent' } as const
const ACCOUNT = randomUUID()
const WORKSPACE = randomUUID()
const TEAM = randomUUID()
const DONE = randomUUID()
const ISS = randomUUID()
const INITIAL = randomUUID()
const KEY = 'fixture-linear-key'
const project: TrackerPolicy = {
  rules: { create: 'allow', close: 'allow', comment: 'allow', cost: 'allow' },
  destination: { kind: 'Linear', name: 'Demo team', linear: { team: TEAM, completed: DONE } },
}
const identity = { accountId: ACCOUNT, workspaceId: WORKSPACE, workspace: 'Example workspace', account: 'Demo account' }
let db: ReturnType<typeof openDb>
let run: ReturnType<typeof createRun>
let issue: LinearIssue
let fake: ReturnType<typeof client>
const changed = vi.fn()
const client = () => ({
  identity: vi.fn(async () => identity),
  verifyDestination: vi.fn(async () => 'Demo team'),
  completedStates: vi.fn(async () => ({ team: 'Demo team', statuses: [{ id: DONE, name: 'Done' }] })),
  read: vi.fn(async () => issue),
  create: vi.fn(async () => issue),
  complete: vi.fn(async () => (issue = { ...issue, state: DONE, stateType: 'completed', stateName: 'Done' })),
  comment: vi.fn(async (_id: string, _body: string) => {}),
})
const confirm = vi.fn<Parameters<typeof createTrackerWriter>[0]['confirm']>(async () => true)
const readUsage = vi.fn(async (_refs: readonly SessionRef[]) => {})

function writer() {
  return createTrackerWriter({
    db, seal: (key) => Buffer.from(key), unseal: (stored) => Buffer.from(stored).toString(),
    client: (key) => { expect(key).toBe(KEY); return fake }, confirm, readUsage, changed,
  })
}

function fixtureRun(ref: SessionRef, folder = FOLDER, parentRef?: string) {
  return createRun(db, { ...ref, folder, parentRef, status: 'idle', model: 'fixture-model', instruction: 'Fixture work', effort: null, permissionProfile: 'auto' })
}

function usage(ref: SessionRef, usdMillions: number, partial = false, model = 'claude-opus-5-5') {
  const path = '/fixture/' + ref.nativeRef
  setScan(db, 'usage_scans', ref.provider, ref.nativeRef, path, 1, partial ? 0 : 100)
  addRecordUsage(db, ref.provider, ref.nativeRef, path, [{ model, variant: '', tokens: { ...NO_TOKENS, input: usdMillions * 1_000_000 } }])
}

async function connected(policy = project) {
  saveTrackerPolicy(db, scope, policy)
  const service = writer()
  await service.connect(KEY)
  return service
}

const createArgs = { title: 'Synthetic issue', description: 'Synthetic description' }
const completeArgs = { issueId: ISS }

beforeEach(() => {
  db = openDb(':memory:')
  run = fixtureRun(OWN)
  changed.mockReset()
  issue = { title: 'Synthetic issue', url: null, stateName: 'In Progress', updatedAt: null, id: ISS, identifier: 'DEMO-1', team: TEAM, creator: ACCOUNT, state: INITIAL, stateType: 'started' }
  fake = client()
  readUsage.mockReset().mockResolvedValue(undefined)
  confirm.mockReset().mockResolvedValue(true)
})
afterEach(() => db.close())

describe('Tracker policy', () => {
  it('uses project overrides and allows a session only to restrict, without carrying permission to another folder', () => {
    saveTrackerPolicy(db, null, { rules: { create: 'allow', comment: 'allow' } })
    saveTrackerPolicy(db, scope, { ...project, rules: { comment: 'deny' } })
    saveTrackerPolicy(db, OWN, { rules: { create: 'ask', comment: 'ask' } })
    const local = effectiveTrackerPolicy(db, FOLDER, OWN)
    expect(local.rules).toMatchObject({ create: 'ask', comment: 'deny', delete: 'deny', conversation: 'deny', cost: 'deny' })
    expect(trackerGuidance(local)).toContain('Linear at "Demo team"')
    expect(trackerGuidance(effectiveTrackerPolicy(db, '/different/project', null))).not.toContain('ALLOW:')
    expect(() => parseTrackerPolicy(OWN, { rules: { cost: 'allow' } })).toThrow('Invalid tracker permission.')
    expect(() => parseTrackerPolicy(null, project)).toThrow('Choose a project')
  })

  it('carries restrictions and refusals to descendants across providers', () => {
    const side = { provider: 'gemini', nativeRef: 'side-session' } as const
    fixtureRun(side, FOLDER, sessionRefKey(OWN.provider, OWN.nativeRef))
    saveTrackerPolicy(db, scope, project)
    saveTrackerPolicy(db, OWN, { rules: { close: 'deny' } })
    expect(effectiveTrackerPolicy(db, FOLDER, side).rules.close).toBe('deny')
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    expect(effectiveTrackerPolicy(db, FOLDER, side).refused).toBe(true)
  })

  it.each(['Jira', 'Notion', 'GitHub', 'GitLab', 'Other'] as const)('describes the chosen %s destination without widening rights', (kind) => {
    saveTrackerPolicy(db, scope, { rules: { update: 'allow' }, destination: { kind, name: 'Example destination' } })
    const guidance = trackerGuidance(effectiveTrackerPolicy(db, FOLDER, null))
    expect(guidance).toContain(kind + ' at "Example destination"')
    expect(guidance).toContain('ALLOW: Update tickets.')
    expect(guidance).toContain('Follow stricter session instructions')
  })
})

describe('Native Linear cost reporting', () => {
  it('writes once with concurrent and restarted completions, and only sends aggregate cost to the same issue', async () => {
    const service = await connected()
    usage(OWN, 1)
    await expect(service.write(run.id, 'create', createArgs)).resolves.toContain(ISS)
    expect(fake.create.mock.calls).toEqual([[TEAM, createArgs.title, createArgs.description, undefined]])
    const results = await Promise.all([
      service.write(run.id, 'close', completeArgs),
      service.write(run.id, 'close', completeArgs),
      writer().write(run.id, 'close', completeArgs),
    ])
    expect(results[0]).toContain('Orbit posted')
    for (const result of results) expect(result).toMatch(/Orbit posted|already been claimed|has an unconfirmed outcome/)
    await expect(writer().write(run.id, 'close', completeArgs)).resolves.toContain('Orbit posted')
    expect(ticketsForSession(db, OWN.provider, OWN.nativeRef)).toMatchObject([{ id: 'DEMO-1', statusType: 'completed' }])
    expect(changed.mock.calls).toEqual([[[OWN]], [[OWN]]])
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.comment.mock.calls).toEqual([[ISS, '**Orbit estimate at API list prices**\n\n$4.00 · Session only\n\nUsage recorded at completion. This estimate is separate from your bill.', undefined]])
    expect(readUsage.mock.calls).toEqual([[ [OWN] ]])
  })

  it('denies risky writes and reports missing permission separately from a provider refusal', async () => {
    const service = writer()
    saveTrackerPolicy(db, scope, { ...project, rules: { create: 'deny' } })
    await expect(service.write(run.id, 'create', createArgs)).rejects.toThrow('Deny')
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('no authorized native Linear connection')
    await service.connect(KEY)
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('provider declined')
    expect(fake.create).not.toHaveBeenCalled()
    expect(fake.complete).not.toHaveBeenCalled()
  })

  it('asks before a native write and cancels if the user declines', async () => {
    const service = await connected({ ...project, rules: {} })
    confirm.mockResolvedValueOnce(false)
    await expect(service.write(run.id, 'create', createArgs)).rejects.toThrow('declined')
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ action: 'create', team: 'Demo team', ticket: createArgs.title, description: createArgs.description })
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('never backfills when cost permission was missing at creation or revoked and re-enabled', async () => {
    const service = await connected({ ...project, rules: { ...project.rules, cost: 'deny' } })
    await service.write(run.id, 'create', createArgs)
    saveTrackerPolicy(db, scope, project)
    await expect(service.write(run.id, 'close', completeArgs)).resolves.toContain('Cost sharing was not continuously authorized')
    expect(readUsage).not.toHaveBeenCalled()
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('invalidates the grant even if an intervening revocation was reversed before completion', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    saveTrackerPolicy(db, OWN, { rules: { cost: 'deny' } })
    saveTrackerPolicy(db, OWN, { rules: {} })
    await expect(service.write(run.id, 'close', completeArgs)).resolves.toContain('Cost sharing was not continuously authorized')
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('stops an in-flight report after revocation and does not retry from a duplicate completion', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    readUsage.mockImplementationOnce(async () => {
      saveTrackerPolicy(db, OWN, { rules: { cost: 'deny' } })
    })
    await expect(service.write(run.id, 'close', completeArgs)).resolves.toContain('permission or the Linear connection changed')
    saveTrackerPolicy(db, OWN, { rules: {} })
    await expect(writer().write(run.id, 'close', completeArgs)).resolves.toContain('Orbit will not retry')
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('excludes unauthorized children, deduplicates resumed children and labels unknown coverage', async () => {
    const service = await connected({ ...project, rules: { ...project.rules, sides: 'allow' } })
    const parent = sessionRefKey(OWN.provider, OWN.nativeRef)
    const side = { provider: 'claude', nativeRef: 'sample-side' } as const
    const privateSide = { provider: 'gemini', nativeRef: 'sample-private' } as const
    fixtureRun(side, FOLDER, parent)
    fixtureRun(side, FOLDER, parent)
    fixtureRun(privateSide, '/other/project', parent)
    usage(OWN, 1)
    usage(side, 1, true)
    usage(privateSide, 1)
    await service.write(run.id, 'create', createArgs)
    await service.write(run.id, 'close', completeArgs)
    expect(readUsage.mock.calls).toEqual([[ [OWN, side] ]])
    const body = fake.comment.mock.calls[0]![1]
    expect(body).toContain('$8.00 · Session and 1 included side session')
    expect(body).toContain('Partial coverage')
    expect(body).not.toMatch(/sample|gemini|claude|project/)
  })

  it('bounds reads even when a session has many descendants', async () => {
    const service = await connected({ ...project, rules: { ...project.rules, sides: 'allow' } })
    const parent = sessionRefKey(OWN.provider, OWN.nativeRef)
    for (let index = 0; index < 40; index++) fixtureRun({ provider: 'claude', nativeRef: 'side-' + index }, FOLDER, parent)
    usage(OWN, 1)
    await service.write(run.id, 'create', createArgs)
    await service.write(run.id, 'close', completeArgs)
    expect(readUsage.mock.calls[0]?.[0]).toHaveLength(33)
    expect(fake.comment.mock.calls[0]?.[1]).toContain('Partial coverage')
  })

  it('rejects an issue moved to another team, a different creator or an unrelated session', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    await expect(service.write(fixtureRun({ provider: 'claude', nativeRef: 'other-session' }).id, 'close', completeArgs)).rejects.toThrow('by this session')
    fake.read.mockResolvedValueOnce({ ...issue, team: randomUUID() })
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('identity, team, or creator')
    fake.read.mockResolvedValueOnce({ ...issue, creator: randomUUID() })
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('identity, team, or creator')
    fake.identity.mockResolvedValueOnce({ ...identity, workspaceId: randomUUID() })
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('different account or workspace')
    expect(fake.complete).not.toHaveBeenCalled()
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('withholds the estimate when the remote ticket moves while usage is read', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    readUsage.mockImplementationOnce(async () => {
      issue = { ...issue, team: randomUUID() }
    })
    await expect(service.write(run.id, 'close', completeArgs)).resolves.toContain('identity, team, or creator did not match')
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('does not post for tickets closed externally or after replacement of the Linear connection', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    fake.read.mockResolvedValueOnce({ ...issue, stateType: 'completed' })
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('does not backfill')
    service.disconnect()
    await service.connect(KEY)
    await expect(service.write(run.id, 'close', completeArgs)).rejects.toThrow('by this session in this destination')
    expect(fake.complete).not.toHaveBeenCalled()
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('does not retry an ambiguous comment result', async () => {
    const service = await connected()
    await service.write(run.id, 'create', createArgs)
    fake.comment.mockRejectedValueOnce(new Error('Linear timed out'))
    await expect(service.write(run.id, 'close', completeArgs)).resolves.toContain('Cost report was not confirmed. Linear timed out')
    await expect(writer().write(run.id, 'close', completeArgs)).resolves.toContain('Orbit will not retry')
    expect(fake.comment).toHaveBeenCalledTimes(1)
  })

  it('routes a live MCP write, but never calls the native writer for a non-live session', async () => {
    const service = await connected()
    const noop = async () => ''
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_linear_ticket', arguments: createArgs } }
    const handlers = {
      start: noop, send: noop, wait: noop, read: noop, list: noop, cost: noop, notify: noop,
      live: vi.fn(async () => false), trackerWrite: service.write,
    }
    expect(await answerMcp(run.id, request, handlers, '0')).toMatchObject({ result: { isError: true } })
    expect(fake.create).not.toHaveBeenCalled()
    handlers.live.mockResolvedValueOnce(true)
    expect(await answerMcp(run.id, request, handlers, '0')).toMatchObject({ result: { content: [{ text: expect.stringContaining(ISS) }] } })
    expect(fake.create).toHaveBeenCalledTimes(1)
  })
})

describe('Linear transport', () => {
  it('authenticates only to the fixed host, refuses redirects, and suppresses remote error bodies', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ errors: [{ message: 'private-value' }] })))
    await expect(linearClient(KEY, fetch).identity()).rejects.toThrow(/^Linear refused or could not complete the operation\.$/)
    expect(fetch.mock.calls[0]).toEqual(['https://api.linear.app/graphql', expect.objectContaining({
      redirect: 'error', headers: { Authorization: KEY, 'Content-Type': 'application/json' },
    })])
  })
})
