// @vitest-environment node
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { directoryKey } from '../../../src/main/paths'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionRefKey } from '../../../src/shared/board'
import type { TrackerPolicy } from '../../../src/shared/trackerPermissions'
import { NO_TOKENS } from '../../../src/main/cost/types'
import { addRecordUsage } from '../../../src/main/store/costs'
import { openDb } from '../../../src/main/store/db'
import { ticketsForSession } from '../../../src/main/store/tickets'
import { createRun } from '../../../src/main/store/runs'
import { setScan, type SessionRef } from '../../../src/main/store/scans'
import { linearClient, type LinearIssue } from '../../../src/main/tickets/linear'
import { projectApproval } from '../../../src/main/tickets/projectApproval'
import { saveEditedPolicy, codexTrackerGuidance, runTrackerGuidance, trackerPolicy, effectiveTrackerPolicy, parseTrackerPolicy, parseTrackerScope, recordTrackerRefusal, saveTrackerPolicy, trackerGuidance } from '../../../src/main/tickets/policy'
import { createTrackerWriter } from '../../../src/main/tickets/writer'
import { answerMcp } from '../../../src/main/sessionTools/mcp'

const FOLDER = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-tracker-')))
afterAll(() => rmSync(FOLDER, { recursive: true, force: true }))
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
  const created = createRun(db, { ...ref, folder, parentRef, status: 'idle', model: 'fixture-model', instruction: 'Fixture work', effort: null, permissionProfile: 'auto' })
  const info = statSync(folder, { bigint: true, throwIfNoEntry: false })
  if (info) db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(created.id, directoryKey(info))
  return created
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
  it('keeps a parent refusal effective while a child is still attaching to the provider', async () => {
    await connected()
    const child = createRun(db, { provider: 'claude', folder: FOLDER, parentRef: sessionRefKey(OWN.provider, OWN.nativeRef),
      model: 'fixture-model', instruction: 'Fixture work', effort: null, permissionProfile: 'auto' })
    expect(runTrackerGuidance(db, child.id)).toContain('native Linear reporting')
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    expect(runTrackerGuidance(db, child.id)).toContain('stop the tracker operation')
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('directs ordinary sessions to their own connector and reserves reporting for configured accounts', async () => {
    const guidance = () => runTrackerGuidance(db, run.id)
    const service = await connected({ rules: { create: 'allow' }, destination: { kind: 'Linear', name: 'Demo team' } })
    expect(guidance()).toContain('provider connector')
    expect(guidance()).toContain('ALLOW: Create tickets.')
    saveTrackerPolicy(db, scope, project)
    expect(guidance()).toContain('native Linear reporting')
    service.disconnect()
    expect(guidance()).toContain('provider connector')
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    expect(guidance()).toContain('stop the tracker operation')
    expect(guidance()).not.toContain('provider connector')
    expect(fake.create).not.toHaveBeenCalled()
  })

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

describe('Standing project approval', () => {
  const args = { kind: 'Linear', destination: 'Demo workspace / Example team', actions: ['create', 'close'] }
  const allow = async () => true

  it('asks once via MCP and remembers only the approved actions for future sessions in that exact folder', async () => {
    const approve = vi.fn(allow)
    const live = () => true
    const noop = async () => ''
    const handlers = {
      start: noop, send: noop, wait: noop, read: noop, list: noop, cost: noop, notify: noop,
      live: async () => true, projectApproval: projectApproval(db, live, approve),
    }
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_project_tracker_approval', arguments: args } }
    const { signal } = new AbortController()
    expect(await answerMcp(run.id, request, handlers, '0', signal)).toMatchObject({ result: { content: [{ text: expect.stringContaining('ALLOW: Create tickets, Complete tickets.') }] } })
    expect(approve).toHaveBeenCalledWith(expect.stringContaining(FOLDER), signal)
    expect(approve).toHaveBeenCalledWith(expect.stringContaining(args.destination), signal)
    expect(approve).toHaveBeenCalledWith(expect.stringContaining('• Create tickets\n• Complete tickets'), signal)
    const next = fixtureRun({ provider: 'codex', nativeRef: 'second-thread' })
    const guidance = codexTrackerGuidance(db, 'second-thread', next.id)
    expect(guidance).toContain(args.destination)
    expect(guidance).toContain('ASK: Update tickets, Comment on tickets.')
    expect(guidance).toContain('DENY: Share estimated API cost, Include side sessions in the estimate, Share conversation content, Delete tickets.')
    expect(await projectApproval(db, live, approve)(next.id, args)).toBe(guidance)
    expect(approve).toHaveBeenCalledTimes(1)
    expect(runTrackerGuidance(db, fixtureRun({ provider: 'gemini', nativeRef: 'another' }, FOLDER + '/nested').id)).not.toContain(args.destination)
    saveTrackerPolicy(db, scope, { rules: {} })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('asks only for new actions when a request includes actions already allowed', async () => {
    const confirm = vi.fn<Parameters<typeof projectApproval>[2]>(allow)
    const request = projectApproval(db, () => true, confirm)
    await request(run.id, { ...args, actions: ['create'] })
    saveTrackerPolicy(db, null, { rules: { update: 'allow' } })
    confirm.mockClear()

    const next = fixtureRun({ provider: 'codex', nativeRef: 'next-run' })
    const mixed = { ...args, actions: ['create', 'update', 'close'] }
    expect(await request(next.id, mixed)).toContain('ALLOW: Create tickets, Update tickets, Complete tickets.')
    expect(confirm).toHaveBeenCalledTimes(1)
    const detail = confirm.mock.calls[0]![0]
    expect(detail).toContain('• Complete tickets')
    expect(detail).not.toMatch(/• (Create|Update) tickets/)
    expect(await request(next.id, mixed)).toContain('ALLOW: Create tickets, Update tickets, Complete tickets.')
    expect(confirm).toHaveBeenCalledTimes(1)

    saveTrackerPolicy(db, null, { rules: { update: 'ask' } })
    expect(runTrackerGuidance(db, next.id)).toContain('ASK: Update tickets')
  })

  it('explains why a saved grant cannot clear a refusal for a resumed session or child', async () => {
    const parent = { provider: 'codex', nativeRef: 'fixture-thread' } as const
    const first = fixtureRun(parent)
    const confirm = vi.fn(allow)
    const request = projectApproval(db, () => true, confirm)
    await request(first.id, args)
    const grant = trackerPolicy(db, scope)
    confirm.mockClear()
    recordTrackerRefusal(db, parent.provider, parent.nativeRef)

    const resumed = fixtureRun(parent)
    const child = fixtureRun({ provider: 'gemini', nativeRef: 'fixture-child' }, FOLDER, sessionRefKey(parent.provider, parent.nativeRef))
    const resumedGuidance = codexTrackerGuidance(db, parent.nativeRef, resumed.id)
    expect(resumedGuidance).toContain('Project approval cannot clear')
    expect(resumedGuidance).toContain('Do not ask for approval again')
    expect(resumedGuidance).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, child.id)).toBe(resumedGuidance)
    await expect(request(resumed.id, args)).rejects.toThrow(resumedGuidance)
    await expect(request(child.id, args)).rejects.toThrow(resumedGuidance)
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual(grant)
  })

  it('requires a live parent and never proposes a denied, restricted or sensitive action or a replacement destination', async () => {
    const confirm = vi.fn(allow)
    const request = projectApproval(db, () => true, confirm)
    const side = fixtureRun({ provider: 'codex', nativeRef: 'child' }, FOLDER, sessionRefKey(OWN.provider, OWN.nativeRef))
    await expect(request(side.id, args)).rejects.toThrow('parent')
    await expect(projectApproval(db, () => false, confirm)(run.id, args)).rejects.toThrow('live')
    for (const extra of [{ actions: ['cost'] }, { actions: ['delete'] }, { actions: ['conversation'] }, { actions: [] },
      { folder: '/different' }, { destination: 'Example\nOther' }, { destination: 'Example\u202eOther' }]) {
      await expect(request(run.id, { ...args, ...extra })).rejects.toThrow()
    }
    saveTrackerPolicy(db, null, { rules: { comment: 'allow' } })
    await expect(request(run.id, args)).rejects.toThrow('Settings')
    saveTrackerPolicy(db, null, { rules: { create: 'deny' } })
    await expect(request(run.id, args)).rejects.toThrow('Settings')
    saveTrackerPolicy(db, null, { rules: {} })
    saveTrackerPolicy(db, OWN, { rules: { close: 'ask' } })
    await expect(request(run.id, args)).rejects.toThrow('Settings')
    saveTrackerPolicy(db, OWN, { rules: {} })
    saveTrackerPolicy(db, scope, project)
    await expect(request(run.id, args)).rejects.toThrow('Settings')
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    await expect(request(run.id, args)).rejects.toThrow('provider declined')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('refuses ambiguous parent paths on both grant and use, even when they normalize to a configured folder', async () => {
    const other = fixtureRun({ provider: 'codex', nativeRef: 'other' }, FOLDER + '/link/..')
    saveTrackerPolicy(db, scope, project)
    expect(runTrackerGuidance(db, other.id)).not.toContain('ALLOW:')
    await expect(projectApproval(db, () => true, allow)(other.id, args)).rejects.toThrow('project folder')
  })

  it('honors an explicit denial through an ordinary parent path and never grants through a redirected one', () => {
    const child = join(FOLDER, 'ordinary')
    mkdirSync(child)
    saveTrackerPolicy(db, scope, { destination: project.destination, rules: { create: 'deny', update: 'allow' } })
    const plain = fixtureRun({ provider: 'codex', nativeRef: 'ordinary' }, child + '/..')
    expect(runTrackerGuidance(db, plain.id)).toContain('DENY: Create tickets')
    expect(runTrackerGuidance(db, plain.id)).toContain('ALLOW: Update tickets.')
    const alias = join(FOLDER, 'alias')
    symlinkSync(FOLDER, alias)
    saveTrackerPolicy(db, { folder: alias }, { destination: project.destination, rules: { comment: 'allow', close: 'deny' } })
    const viaAlias = fixtureRun({ provider: 'codex', nativeRef: 'alias' }, alias + '/ordinary/..')
    const guidance = runTrackerGuidance(db, viaAlias.id)
    expect(guidance).toContain('ALLOW: Comment on tickets.')
    expect(guidance).toContain('DENY: Complete tickets')
    expect(guidance).not.toContain('ALLOW: Update tickets.')
    const redirected = join(FOLDER, 'redirected')
    symlinkSync(FOLDER, redirected)
    const linked = fixtureRun({ provider: 'codex', nativeRef: 'redirected' }, redirected + '/..')
    expect(runTrackerGuidance(db, linked.id)).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, linked.id)).toContain('DENY: Create tickets')
  })

  it('rejects a stale Settings save and accepts an edit to the newly approved policy', async () => {
    const stale = trackerPolicy(db, scope)
    await projectApproval(db, () => true, allow)(run.id, args)
    expect(() => saveEditedPolicy(db, scope, { rules: { update: 'deny' } }, stale)).toThrow('permissions changed')
    const saved = trackerPolicy(db, scope)
    expect(saved.rules.create).toBe('allow')
    expect(saveEditedPolicy(db, scope, { ...saved, rules: { create: 'deny' } }, saved).rules.create).toBe('deny')
  })

  it('keeps the native team and account visible and checks for a changed connection', async () => {
    const service = await connected({ destination: project.destination, rules: { create: 'ask' } })
    const native = { ...args, destination: 'Demo team' }
    const change = projectApproval(db, () => true, async () => { await service.connect(KEY); return true })
    await expect(change(run.id, native)).rejects.toThrow('changed')
    expect(trackerPolicy(db, scope).rules.create).toBe('ask')
    const approve = projectApproval(db, () => true, async (detail) => {
      expect(detail).toContain(TEAM)
      expect(detail).toContain(identity.workspace)
      expect(detail).toContain(identity.account)
      return true
    })
    await approve(run.id, native)
    expect(trackerPolicy(db, scope).destination).toEqual(project.destination)
    await service.write(run.id, 'create', createArgs)
    expect(confirm).not.toHaveBeenCalled()
    expect(fake.create).toHaveBeenCalledTimes(1)
  })

  it('rejects a redirected link before prompting and drops approval when the directory is replaced', async () => {
    const folder = join(FOLDER, 'current')
    const next = join(FOLDER, 'other')
    mkdirSync(next)
    symlinkSync(FOLDER, folder)
    const linked = fixtureRun({ provider: 'codex', nativeRef: 'linked' }, folder)
    unlinkSync(folder)
    symlinkSync(next, folder)
    const confirm = vi.fn(allow)
    await expect(projectApproval(db, () => true, confirm)(linked.id, args)).rejects.toThrow('real project folder')
    expect(confirm).not.toHaveBeenCalled()
    const direct = fixtureRun({ provider: 'codex', nativeRef: 'direct' }, next)
    await projectApproval(db, () => true, confirm)(direct.id, args)
    const saved = trackerPolicy(db, { folder: next })
    saveEditedPolicy(db, { folder: next }, { ...saved, rules: { ...saved.rules, update: 'deny' } }, saved)
    expect(runTrackerGuidance(db, direct.id)).toContain('ALLOW:')
    renameSync(next, next + '-old')
    mkdirSync(next)
    expect(runTrackerGuidance(db, direct.id)).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, direct.id)).not.toContain(args.destination)
    confirm.mockClear()
    await expect(projectApproval(db, () => true, confirm)(direct.id, args)).rejects.toThrow('folder changed')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('keeps existing settings accessible for project names with a zero-width joiner', () => {
    const folder = join(FOLDER, '👩‍💻')
    saveTrackerPolicy(db, { folder }, project)
    expect(trackerPolicy(db, parseTrackerScope({ folder }))).toEqual(project)
    expect(runTrackerGuidance(db, fixtureRun({ ...OWN, nativeRef: 'unicode' }, folder).id)).toContain('ALLOW:')
  })

  it('does not give a live session the replacement project’s grant', async () => {
    const folder = join(FOLDER, 'replaced')
    mkdirSync(folder)
    const old = fixtureRun({ provider: 'codex', nativeRef: 'before' }, folder)
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    const fresh = fixtureRun({ provider: 'codex', nativeRef: 'after' }, folder)
    const service = writer()
    await service.connect(KEY)
    saveTrackerPolicy(db, { folder }, { destination: project.destination, rules: {} })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(codexTrackerGuidance(db, 'after')).toContain('ALLOW:')
    expect(codexTrackerGuidance(db, 'before')).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, old.id)).not.toContain('Demo team')
    await expect(service.write(old.id, 'create', createArgs)).rejects.toThrow('no native Linear destination')
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('keeps the existing completion permission for a pre-upgrade run without granting creation', async () => {
    const service = await connected({ destination: project.destination, rules: { close: 'allow' } })
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(run.id)
    await service.write(run.id, 'create', createArgs)
    const fresh = fixtureRun({ provider: 'codex', nativeRef: 'new-session' })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team', actions: ['create'] })
    expect(runTrackerGuidance(db, run.id)).toContain('ALLOW: Complete tickets.')
    expect(runTrackerGuidance(db, run.id)).toContain('ASK: Create tickets')
    confirm.mockClear()
    await service.write(run.id, 'close', completeArgs)
    expect(confirm).not.toHaveBeenCalled()
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.comment).not.toHaveBeenCalled()
    const saved = trackerPolicy(db, scope)
    saveEditedPolicy(db, scope, { ...saved, rules: { ...saved.rules, close: 'ask' } }, saved)
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('still asks an older session to confirm a completion that was never approved for it', async () => {
    const service = await connected({ destination: project.destination, rules: {} })
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(run.id)
    await service.write(run.id, 'create', createArgs)
    const fresh = fixtureRun({ provider: 'codex', nativeRef: 'new-session' })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    confirm.mockClear()
    await service.write(run.id, 'close', completeArgs)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(fake.complete).toHaveBeenCalledTimes(1)
    expect(fake.comment).not.toHaveBeenCalled()
  })

  it('requires new approval after switching Linear accounts', async () => {
    saveTrackerPolicy(db, null, { rules: { create: 'allow', update: 'allow' } })
    const service = await connected({ destination: project.destination, rules: { update: 'deny' } })
    const complete = { ...args, destination: 'Demo team', actions: ['close'] }
    await projectApproval(db, () => true, allow)(run.id, complete)
    await service.connect(KEY)
    expect(runTrackerGuidance(db, run.id)).toContain('ALLOW:')
    fake.identity.mockResolvedValueOnce({ ...identity, accountId: randomUUID() })
    await service.connect(KEY)
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(trackerPolicy(db, scope).rules.create).toBe('ask')
    const reapprove = vi.fn(allow)
    await projectApproval(db, () => true, reapprove)(run.id, complete)
    expect(trackerPolicy(db, scope).rules).toMatchObject({ create: 'ask', update: 'deny', close: 'allow' })
    expect(reapprove).toHaveBeenCalledTimes(1)
    expect(trackerPolicy(db, scope).destination).toEqual(project.destination)
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('permits routine approval for other trackers despite an unrelated native cost setting', async () => {
    saveTrackerPolicy(db, null, { rules: { cost: 'allow' } })
    saveTrackerPolicy(db, scope, { destination: { kind: 'Jira', name: 'Demo' }, rules: {} })
    await projectApproval(db, () => true, allow)(run.id, { kind: 'Jira', destination: 'Demo', actions: ['close'] })
    expect(trackerPolicy(db, scope).rules).toEqual({ close: 'allow' })
  })

  it('never activates sharing by enabling comments while cost is allowed', async () => {
    await connected({ destination: project.destination, rules: { cost: 'allow' } })
    const approve = projectApproval(db, () => true, allow)
    await expect(approve(run.id, { ...args, destination: 'Demo team', actions: ['comment'] })).rejects.toThrow('Settings')
    saveTrackerPolicy(db, scope, { ...project, rules: { cost: 'allow', comment: 'allow' } })
    await expect(approve(run.id, { ...args, destination: 'Demo team', actions: ['close'] })).rejects.toThrow('Settings')
  })

  it('does not save on dismissal, cancellation, or a change during review', async () => {
    await expect(projectApproval(db, () => true, async () => false)(run.id, args)).rejects.toThrow('declined')
    const controller = new AbortController()
    const cancel = projectApproval(db, () => true, async () => { controller.abort(); return true })
    await expect(cancel(run.id, args, controller.signal)).rejects.toThrow()
    const changed = projectApproval(db, () => true, async () => {
      saveTrackerPolicy(db, null, { rules: { create: 'deny' } })
      return true
    })
    await expect(changed(run.id, args)).rejects.toThrow('changed')
    expect(trackerPolicy(db, scope)).toEqual({ rules: {} })
  })

  it('rejects overlapping dialogs and honors a provider refusal during confirmation', async () => {
    const request = projectApproval(db, () => true, async () => {
      await expect(request(run.id, args)).rejects.toThrow('already open')
      recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
      return true
    })
    await expect(request(run.id, args)).rejects.toThrow('provider declined')
    expect(trackerPolicy(db, scope)).toEqual({ rules: {} })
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
