// @vitest-environment node
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { directoryKey } from '../../../src/main/paths'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionRefKey } from '../../../src/shared/board'
import { TRACKER_POLICY_TOOL } from '../../../src/shared/sessionToolNames'
import type { TrackerPolicy } from '../../../src/shared/trackerPermissions'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import type { SessionRef } from '../../../src/main/store/scans'
import { setSetting } from '../../../src/main/store/settings'
import { projectApproval } from '../../../src/main/tickets/projectApproval'
import { trackerWrite } from '../../../src/main/tickets/trackerWrite'
import { connectorRestriction, editableTrackerPolicy, projectIdentity, saveEditedPolicy, codexTrackerGuidance, runTrackerGuidance, trackerPolicy, effectiveTrackerPolicy, parseTrackerPolicy, parseTrackerScope, recordTrackerRefusal, saveTrackerPolicy, trackerGuidance } from '../../../src/main/tickets/policy'
import { answerMcp } from '../../../src/main/sessionTools/mcp'

const FOLDER = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-tracker-')))
afterAll(() => rmSync(FOLDER, { recursive: true, force: true }))
const scope = { folder: FOLDER }
const OWN = { provider: 'claude', nativeRef: 'sample-parent' } as const
const project: TrackerPolicy = {
  rules: { create: 'allow', close: 'allow', comment: 'allow' },
  destination: { kind: 'Linear', name: 'Demo team' },
}
let db: ReturnType<typeof openDb>
let run: ReturnType<typeof createRun>

function fixtureRun(ref: SessionRef, folder = FOLDER, parentRef?: string) {
  const created = createRun(db, { ...ref, folder, parentRef, status: 'idle', model: 'fixture-model', instruction: 'Fixture work', effort: null, permissionProfile: 'auto' })
  const info = statSync(folder, { bigint: true, throwIfNoEntry: false })
  if (info) db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(created.id, directoryKey(info))
  return created
}

beforeEach(() => {
  db = openDb(':memory:')
  run = fixtureRun(OWN)
})
afterEach(() => db.close())

describe('Tracker policy', () => {
  it.each(['linear.createproject', 'linear.UpdateProject', 'linear.save_project', 'mcp__codex_apps__linear_createissue',
    'linear.UpdateIssue', 'linear.bulkupdateissue', 'linear.PostComment', 'mcp__linear__save_issue',
    'mcp__linear_pr_review__create_issue', 'mcp__linear__create_comment', 'mcp__linear__delete_issue', 'mcp__jira__transition_issue',
  ])('identifies the tracker write %s', name => {
    expect(trackerWrite(name)).toBeDefined()
  })

  it.each(['linear.listissues', 'linear.RetrieveEntities', 'linear.ListProjects', 'linear.get_project',
    'github.add_comment_to_pending_review', 'github.add_reply_to_pull_request_comment', 'github.update_review_comment',
    'linear.list_comments', 'calendar.create_project', 'linear.listprojectupdates', 'github.create_repository',
  ])('does not record a tracker write for %s', name => {
    expect(trackerWrite(name)).toBeUndefined()
  })

  it('directs incompatible first-destination grants to settings without suggesting a blocked approval', () => {
    saveTrackerPolicy(db, null, { rules: { close: 'allow' } })
    setSetting(db, 'tickets.completion', 'open')
    const guidance = runTrackerGuidance(db, run.id)
    expect(guidance).toContain('Settings → How Orbit works')
    expect(guidance).not.toContain('request_project_tracker_approval')
  })

  it('keeps Off effective even with explicit grants for deletion and sharing', () => {
    saveTrackerPolicy(db, scope, { ...project, rules: { delete: 'allow', conversation: 'allow' } })
    setSetting(db, 'tickets.mode', 'off')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toMatchObject({ delete: 'deny', conversation: 'deny' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(trackerPolicy(db, scope).rules.delete).toBe('allow')
  })

  it.each(['', 'mcp__orbit__', 'mcp_orbit_', 'orbit.'])('recognizes retired names under %s', prefix => {
    expect(trackerWrite(prefix + 'create_linear_ticket')).toBe('ticket creation')
    expect(trackerWrite(prefix + 'complete_linear_ticket')).toBe('ticket change')
  })

  it.each(['pull_request.add_comment', 'pull_request__add_comment', 'mcp__github__pull_request__add_comment'])(
    'keeps review qualifiers inside the operation %s', name => {
      expect(trackerWrite(name, { server: 'github' })).toBeUndefined()
    })

  it('uses a structured server alias to disambiguate a qualified operation', () => {
    expect(trackerWrite('linear_pr_review.create_issue', { server: 'linear_pr_review' })).toBe('ticket creation')
  })

  it('recognizes an issue saved through a managed server with an opaque name', () => {
    expect(trackerWrite(`mcp__${randomUUID()}__save_issue`, { input: { title: 'Sample' } })).toBe('ticket creation')
  })

  it('distinguishes save operations with and without a prior issue', () => {
    const name = 'mcp__linear__save_issue'
    expect(trackerWrite(name, { input: { title: 'Sample' } })).toBe('ticket creation')
    expect(trackerWrite(name, { input: { id: 'SAMPLE-1' } })).toBe('ticket change')
  })

  it('reports only reviewed operation categories and preserves a refusal across handoffs and changes', () => {
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef, 'project change')
    const child = fixtureRun({ provider: 'gemini', nativeRef: 'blocked' }, FOLDER, sessionRefKey(OWN.provider, OWN.nativeRef))
    const refusal = runTrackerGuidance(db, child.id)
    expect(refusal).toContain('Recorded operation: project change')
    expect(refusal).toContain('stop the tracker operation')
    expect(refusal).toContain('Do not ask for approval again or retry through another tool, identity or destination.')
    expect(refusal).not.toContain('omit the optional `estimate` field')
    expect(refusal).not.toContain('ALLOW:')
    db.prepare('UPDATE tracker_provider_refusals SET operation = ?').run('untrusted payload')
    expect(runTrackerGuidance(db, child.id)).not.toContain('untrusted')
    expect(runTrackerGuidance(db, child.id)).toContain('stop the tracker operation')
  })

  it('keeps a parent refusal effective while a child is still attaching to the provider', async () => {
    saveTrackerPolicy(db, scope, project)
    const child = createRun(db, { provider: 'claude', folder: FOLDER, parentRef: sessionRefKey(OWN.provider, OWN.nativeRef),
      model: 'fixture-model', instruction: 'Fixture work', effort: null, permissionProfile: 'auto' })
    expect(runTrackerGuidance(db, child.id)).toContain('provider connector')
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    expect(runTrackerGuidance(db, child.id)).toContain('stop the tracker operation')
  })

  it('creates no native writer storage and rejects obsolete setup fields', () => {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'tracker_linear_%'").all()).toEqual([])
    expect(() => parseTrackerPolicy(scope, { ...project, destination: { ...project.destination, linear: {} } })).toThrow('Reopen')
    expect(runTrackerGuidance(db, run.id)).toContain('Never copy session_cost')
  })

  it.each([true, false])('retires account-scoped grants without widening permissions (identity %s)', async withIdentity => {
    saveTrackerPolicy(db, null, { rules: { create: 'allow', comment: 'allow' } })
    const directory = directoryKey(statSync(FOLDER, { bigint: true }))
    const legacy = JSON.stringify({
      rules: { close: 'allow', update: 'deny', sides: 'allow', cost: 'allow' },
      destination: { ...project.destination, linear: { team: randomUUID(), completed: randomUUID() } },
      identity: withIdentity ? { directory, account: 'old-account', previous: ['close'] } : undefined,
    })
    db.prepare('INSERT INTO tracker_policies VALUES (?, ?, ?)').run('folder:' + FOLDER, legacy, 'old')
    const saved = trackerPolicy(db, scope)
    expect(saved).toEqual({ destination: project.destination, rules: { create: 'ask', comment: 'ask', close: 'ask', update: 'deny' } })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(db.prepare('SELECT body FROM tracker_policies WHERE scope = ?').get('folder:' + FOLDER)?.body).toBe(legacy)
    const confirm = vi.fn(async () => true)
    await projectApproval(db, () => true, confirm)(run.id, { kind: 'Linear', destination: 'Demo team', actions: ['create'] })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(runTrackerGuidance(db, run.id)).toContain('ALLOW: Create tickets.')
    expect(runTrackerGuidance(db, run.id)).toContain('DENY: Update tickets')
    saveTrackerPolicy(db, null, { rules: { comment: 'deny', close: 'deny' } })
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toMatchObject({ create: 'allow', close: 'deny', comment: 'deny' })
    await expect(projectApproval(db, () => true, confirm)(run.id, {
      kind: 'Linear', destination: 'Demo team', actions: ['comment'],
    })).rejects.toThrow('Settings')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('keeps global denials when retiring a native grant and never prompts to override them', async () => {
    saveTrackerPolicy(db, null, { rules: { close: 'deny' } })
    const legacy = { rules: { close: 'allow' }, destination: { ...project.destination, linear: { team: randomUUID() } } }
    db.prepare('INSERT INTO tracker_policies VALUES (?, ?, ?)').run('folder:' + FOLDER, JSON.stringify(legacy), 'old')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('deny')
    const confirm = vi.fn(async () => true)
    await expect(projectApproval(db, () => true, confirm)(run.id, {
      kind: 'Linear', destination: 'Demo team', actions: ['close'],
    })).rejects.toThrow('Settings')
    expect(confirm).not.toHaveBeenCalled()
    await projectApproval(db, () => true, confirm)(run.id, { kind: 'Linear', destination: 'Demo team', actions: ['create'] })
    expect(trackerPolicy(db, scope).rules).toEqual({ create: 'allow' })
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('deny')
    saveTrackerPolicy(db, null, { rules: { close: 'ask' } })
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('ask')
    saveTrackerPolicy(db, null, { rules: { close: 'allow' } })
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('ask')
  })

  it.each(['allow', 'deny'] as const)('keeps pending actions when a folder is replaced under global %s', async decision => {
    const folder = join(FOLDER, 'replacement-' + decision)
    mkdirSync(folder)
    const legacy = { rules: { close: 'allow' }, destination: { ...project.destination, linear: { team: randomUUID() } } }
    db.prepare('INSERT INTO tracker_policies VALUES (?, ?, ?)').run('folder:' + folder, JSON.stringify(legacy), 'old')
    const approve = projectApproval(db, () => true, async () => true)
    const args = { kind: 'Linear', destination: 'Demo team', actions: ['create'] }
    await approve(fixtureRun({ ...OWN, nativeRef: 'original' }, folder).id, args)
    saveTrackerPolicy(db, null, { rules: { close: decision } })
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    const fresh = fixtureRun({ ...OWN, nativeRef: 'replacement' }, folder)
    expect(trackerPolicy(db, { folder }).destination).toBeUndefined()
    await approve(fresh.id, args)
    saveTrackerPolicy(db, null, { rules: { close: 'deny' } })
    expect(effectiveTrackerPolicy(db, folder, null).rules.close).toBe('deny')
    saveTrackerPolicy(db, null, { rules: { close: 'allow' } })
    expect(effectiveTrackerPolicy(db, folder, null).rules.close).toBe('ask')
  })

  it('keeps automatic restrictions across destination edits until the user changes that action', () => {
    const legacy = { rules: { close: 'allow' }, destination: { ...project.destination, linear: { team: randomUUID() } } }
    db.prepare('INSERT INTO tracker_policies VALUES (?, ?, ?)').run('folder:' + FOLDER, JSON.stringify(legacy), 'old')
    const prior = editableTrackerPolicy(db, scope)
    saveEditedPolicy(db, scope, { ...prior, destination: { kind: 'Linear', name: 'New team' } }, prior)
    saveTrackerPolicy(db, null, { rules: { close: 'deny' } })
    const hidden = trackerPolicy(db, scope)
    expect(hidden.rules.close).toBeUndefined()
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('deny')
    saveEditedPolicy(db, scope, { ...hidden, rules: { close: 'ask' } }, hidden)
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('ask')
  })

  it('uses project overrides and allows a session only to restrict, without carrying permission to another folder', () => {
    saveTrackerPolicy(db, null, { rules: { create: 'allow', comment: 'allow' } })
    saveTrackerPolicy(db, scope, { ...project, rules: { comment: 'deny' } })
    saveTrackerPolicy(db, OWN, { rules: { create: 'ask', comment: 'ask' } })
    const local = effectiveTrackerPolicy(db, FOLDER, OWN)
    expect(local.rules).toMatchObject({ create: 'ask', comment: 'deny', delete: 'deny', conversation: 'deny' })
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

  it('checks even a single plausible project before proposing a new one in automatic mode', () => {
    const parent = { provider: 'codex', nativeRef: 'project-selection' } as const
    const active = fixtureRun(parent)
    saveTrackerPolicy(db, scope, project, projectIdentity(FOLDER)!)
    setSetting(db, 'tickets.mode', 'automatic')
    const guidance = codexTrackerGuidance(db, parent.nativeRef, active.id)
    expect(guidance).toContain('Manage tickets automatically')
    expect(guidance).toContain('Before proposing or creating a Linear project, even to group tickets')
    expect(guidance).toContain('Search only there, including completed projects')
    expect(guidance).toContain('every plausible match, even one')
    expect(guidance).toContain('scope, exclusions, milestones and open and completed issues')
    expect(guidance).toContain('Reuse a clear match')
    expect(guidance).toContain('Pause if evidence is missing or ambiguous')
    expect(guidance).toContain('only if none fits and project creation is authorized')

    recordTrackerRefusal(db, parent.provider, parent.nativeRef, 'project creation')
    const child = fixtureRun({ provider: 'gemini', nativeRef: 'project-child' }, FOLDER, sessionRefKey(parent.provider, parent.nativeRef))
    const stopped = runTrackerGuidance(db, child.id)
    expect(stopped).toContain('Recorded operation: project creation')
    expect(stopped).not.toContain('Linear project')
  })

  it('covers one-off Linear work and grouping existing tickets without granting creation', () => {
    const once = runTrackerGuidance(db, run.id)
    expect(once).toContain('verify the authorized workspace and team. If unclear, pause.')
    expect(once).toContain('every plausible match, even one')
    expect(once).not.toContain('ALLOW:')
    saveTrackerPolicy(db, scope, { destination: project.destination, rules: { create: 'deny', update: 'allow' } })
    const grouping = runTrackerGuidance(db, run.id)
    expect(grouping).toContain('DENY: Create tickets')
    expect(grouping).toContain('Moving tickets requires update permission')
    expect(grouping).not.toContain('use an authorized lookup')
  })

  it('checks project proposals independently of permission to create or move tickets', () => {
    setSetting(db, 'tickets.mode', 'requested')
    saveTrackerPolicy(db, scope, {
      destination: project.destination,
      rules: { create: 'deny', update: 'deny', comment: 'deny', close: 'deny', conversation: 'deny', delete: 'deny' },
    })
    const guidance = runTrackerGuidance(db, run.id)
    expect(guidance).toContain('DENY: Create tickets, Update tickets, Comment on tickets, Complete tickets, Share conversation content, Delete tickets')
    expect(guidance).toContain('every plausible match, even one')
    expect(guidance).toContain('only if none fits and project creation is authorized')
    expect(guidance).not.toContain('use an authorized lookup')
  })

  it('withholds project matching when a cycle prevents verifying tracker permissions', () => {
    saveTrackerPolicy(db, scope, project)
    db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run(sessionRefKey(OWN.provider, OWN.nativeRef), run.id)
    const guidance = runTrackerGuidance(db, run.id)
    expect(guidance).toContain('DENY: Create tickets, Update tickets')
    expect(guidance).not.toContain('Linear project')
  })

  it.each(['Jira', 'Notion', 'GitHub', 'GitLab', 'Other'] as const)('describes the chosen %s destination without widening rights', (kind) => {
    saveTrackerPolicy(db, scope, { rules: { update: 'allow' }, destination: { kind, name: 'Example destination' } })
    const guidance = trackerGuidance(effectiveTrackerPolicy(db, FOLDER, null))
    expect(guidance).toContain(kind + ' at "Example destination"')
    expect(guidance).toContain('ALLOW: Update tickets.')
    expect(guidance).toContain('Follow stricter session instructions')
    expect(guidance).not.toContain('Linear project')
  })
})

describe('Standing project approval', () => {
  const args = { kind: 'Linear', destination: 'Demo workspace / Example team', actions: ['create', 'close'] }
  const allow = async () => true

  it('does not grant around an inherited Ask in an independent handoff', async () => {
    saveTrackerPolicy(db, OWN, { rules: { create: 'ask' } })
    const handoff = fixtureRun({ provider: 'codex', nativeRef: 'independent' })
    db.prepare('INSERT INTO parent_session_starts VALUES (?, ?, ?, ?)').run(handoff.id, sessionRefKey(OWN.provider, OWN.nativeRef), run.id, 1)
    expect(runTrackerGuidance(db, handoff.id)).toContain('one-time approval for Create tickets')
    const confirm = vi.fn(allow)
    await expect(projectApproval(db, () => true, confirm)(handoff.id, args)).rejects.toThrow(/Settings|per-write/)
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual({ rules: {} })
  })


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
    expect(guidance).toContain('DENY: Share conversation content, Delete tickets.')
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
    setSetting(db, 'tickets.mode', 'ask')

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

  it('matches a custom tracker refusal through an ordinary parent path before destination confirmation', () => {
    const child = join(FOLDER, 'custom-tracker')
    mkdirSync(child)
    saveTrackerPolicy(db, scope, { rules: {}, destination: { kind: 'Other', name: 'Demo Board' } })
    setSetting(db, 'tickets.mode', 'automatic')
    const other = { provider: 'codex', nativeRef: 'custom' } as const
    const active = fixtureRun(other, child + '/..')
    recordTrackerRefusal(db, other.provider, other.nativeRef)
    expect(connectorRestriction(db, other, active.id)?.blocks('demo-board', 'add_record')).toBe(true)
  })

  it('rejects a stale Settings save and accepts an edit to the newly approved policy', async () => {
    const stale = trackerPolicy(db, scope)
    await projectApproval(db, () => true, allow)(run.id, args)
    expect(() => saveEditedPolicy(db, scope, { rules: { update: 'deny' } }, stale)).toThrow('permissions changed')
    const saved = trackerPolicy(db, scope)
    expect(saved.rules.create).toBe('allow')
    expect(saveEditedPolicy(db, scope, { ...saved, rules: { create: 'deny' } }, saved).rules.create).toBe('deny')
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
    saveTrackerPolicy(db, { folder }, { destination: project.destination, rules: {} })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(codexTrackerGuidance(db, 'after')).toContain('ALLOW:')
    expect(codexTrackerGuidance(db, 'before')).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, old.id)).not.toContain('Demo team')
  })

  it('keeps the existing completion permission for a pre-upgrade run without granting creation', async () => {
    saveTrackerPolicy(db, scope, { destination: project.destination, rules: { close: 'allow' } })
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(run.id)
    const fresh = fixtureRun({ provider: 'codex', nativeRef: 'new-session' })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team', actions: ['create'] })
    expect(runTrackerGuidance(db, run.id)).toContain('ALLOW: Complete tickets.')
    setSetting(db, 'tickets.mode', 'automatic')
    expect(runTrackerGuidance(db, run.id)).toContain('ALLOW: Complete tickets.')
    expect(runTrackerGuidance(db, run.id)).toContain('Start a new session for automatic access')
    expect(runTrackerGuidance(db, run.id)).toContain('ASK: Create tickets')
    setSetting(db, 'tickets.mode', 'inherit')
    const saved = trackerPolicy(db, scope)
    saveEditedPolicy(db, scope, { ...saved, rules: { ...saved.rules, close: 'ask' } }, saved)
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('still asks an older session to confirm a completion that was never approved for it', async () => {
    saveTrackerPolicy(db, scope, { destination: project.destination, rules: {} })
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(run.id)
    const fresh = fixtureRun({ provider: 'codex', nativeRef: 'new-session' })
    await projectApproval(db, () => true, allow)(fresh.id, { ...args, destination: 'Demo team' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules.close).toBe('ask')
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

describe('Ticket workflow preferences', () => {
  it('preserves legacy permissions and guidance for unset or unrecognized preferences', () => {
    saveTrackerPolicy(db, scope, project)
    const original = effectiveTrackerPolicy(db, FOLDER, OWN, run.id)
    const guidance = runTrackerGuidance(db, run.id)
    expect(original.rules).toEqual({ create: 'allow', close: 'allow', comment: 'allow', update: 'ask', conversation: 'deny', delete: 'deny' })
    expect(guidance).toContain('ALLOW: Create tickets, Comment on tickets, Complete tickets.')
    expect(guidance).toContain('Check this session’s provider connector before writing.')
    expect(guidance).not.toContain('associated with this work')
    setSetting(db, 'tickets.mode', 'unexpected')
    setSetting(db, 'tickets.completion', '')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id)).toEqual(original)
    expect(runTrackerGuidance(db, run.id)).toBe(guidance)
  })

  const allAllowed = { create: 'allow', update: 'allow', comment: 'allow', close: 'allow', conversation: 'allow', delete: 'allow' }
  const allActions = 'ALLOW: Create tickets, Update tickets, Comment on tickets, Complete tickets, Share conversation content, Delete tickets.'

  it('uses one automatic choice across existing, new and side sessions without overwriting saved project rules', () => {
    const saved = { ...project, rules: { create: 'ask', update: 'deny' } } as const
    saveTrackerPolicy(db, scope, saved, projectIdentity(FOLDER)!)
    saveTrackerPolicy(db, null, { rules: { delete: 'deny' } })
    const prior = effectiveTrackerPolicy(db, FOLDER, OWN, run.id)
    setSetting(db, 'tickets.mode', 'automatic')
    const second = fixtureRun({ provider: 'codex', nativeRef: 'next' })
    const child = fixtureRun({ provider: 'gemini', nativeRef: 'worker' }, FOLDER, sessionRefKey(OWN.provider, OWN.nativeRef))
    for (const id of [run.id, second.id, child.id]) {
      expect(runTrackerGuidance(db, id)).toContain(allActions)
      expect(runTrackerGuidance(db, id)).toContain('verify it shipped')
    }
    expect(codexTrackerGuidance(db, 'next', second.id)).toContain(allActions)
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toEqual(allAllowed)
    expect(trackerPolicy(db, scope)).toEqual(saved)
    setSetting(db, 'tickets.mode', 'requested')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toEqual(prior.rules)
    expect(runTrackerGuidance(db, run.id)).toContain('only when the user explicitly requests the ticket action')
    expect(runTrackerGuidance(db, run.id)).not.toContain('associated with this work')
  })

  it('confirms a missing destination once, discloses all six actions and persists no automatic grants', async () => {
    setSetting(db, 'tickets.mode', 'automatic')
    const confirm = vi.fn<Parameters<typeof projectApproval>[2]>(async () => true)
    const request = projectApproval(db, () => true, confirm)
    const args = { kind: 'Linear', destination: 'Demo team', actions: ['create'] }
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, run.id)).toContain('confirm the project destination')
    expect(await request(run.id, args)).toContain(allActions)
    expect(confirm.mock.calls[0]![0]).toContain('delete tickets')
    expect(confirm.mock.calls[0]![0]).toContain('share conversation content')
    expect(trackerPolicy(db, scope)).toEqual({ destination: project.destination, rules: {} })
    expect(await request(run.id, { ...args, actions: ['update', 'close'] })).toContain(allActions)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(trackerGuidance(effectiveTrackerPolicy(db, '/different/project', null))).not.toContain('ALLOW:')
    setSetting(db, 'tickets.mode', 'inherit')
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('keeps explicit session restrictions, completion preferences and provider refusals in automatic mode', () => {
    saveTrackerPolicy(db, scope, project, projectIdentity(FOLDER)!)
    setSetting(db, 'tickets.mode', 'automatic')
    saveTrackerPolicy(db, OWN, { rules: { create: 'ask', delete: 'deny' } })
    const side = { provider: 'gemini', nativeRef: 'side' } as const
    const child = fixtureRun(side, FOLDER, sessionRefKey(OWN.provider, OWN.nativeRef))
    for (const [choice, close] of [['ask', 'ask'], ['open', 'deny'], ['verified', 'allow']] as const) {
      setSetting(db, 'tickets.completion', choice)
      expect(effectiveTrackerPolicy(db, FOLDER, side, child.id).rules).toEqual({ ...allAllowed, create: 'ask', delete: 'deny', close })
    }
    recordTrackerRefusal(db, OWN.provider, OWN.nativeRef)
    expect(runTrackerGuidance(db, child.id)).toContain('stop the tracker operation')
    expect(runTrackerGuidance(db, child.id)).not.toContain('ALLOW:')
  })

  it('does not expand access for an unverified launch at an older destination without a directory identity', () => {
    saveTrackerPolicy(db, scope, { rules: {}, destination: project.destination })
    setSetting(db, 'tickets.mode', 'automatic')
    db.prepare('UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(run.id)
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, run.id)).not.toContain('Demo team')
  })

  it('requires confirmation before giving a replacement folder automatic access to an older path-only destination', async () => {
    const folder = join(FOLDER, 'legacy-automatic')
    mkdirSync(folder)
    saveTrackerPolicy(db, { folder }, project)
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    const fresh = fixtureRun({ ...OWN, nativeRef: 'legacy-replacement' }, folder)
    setSetting(db, 'tickets.mode', 'automatic')
    expect(runTrackerGuidance(db, fresh.id)).not.toContain('ALLOW:')
    const confirm = vi.fn(async () => true)
    await expect(projectApproval(db, () => true, confirm)(fresh.id, { kind: 'Jira', destination: 'Other' })).rejects.toThrow('Settings')
    expect(confirm).not.toHaveBeenCalled()
    const original = editableTrackerPolicy(db, { folder })
    expect(original).toMatchObject({ confirmDestination: true })
    saveEditedPolicy(db, { folder }, original, original)
    expect(editableTrackerPolicy(db, { folder })).toMatchObject({ ...project, confirmDestination: false })
    expect(runTrackerGuidance(db, fresh.id)).toContain(allActions)
  })

  it('rejects a stale confirmation when the selected folder is replaced while Settings is open', () => {
    const folder = join(FOLDER, 'stale-confirmation')
    mkdirSync(folder)
    saveTrackerPolicy(db, { folder }, project)
    setSetting(db, 'tickets.mode', 'automatic')
    const original = editableTrackerPolicy(db, { folder })
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    expect(() => saveEditedPolicy(db, { folder }, original, original)).toThrow('folder changed')
    expect(runTrackerGuidance(db, fixtureRun({ ...OWN, nativeRef: 'stale' }, folder).id)).not.toContain('ALLOW:')
  })

  it('does not activate old global grants when saving a new destination under project rules', () => {
    saveTrackerPolicy(db, null, { rules: { create: 'allow', delete: 'allow' } })
    saveEditedPolicy(db, scope, { destination: project.destination, rules: {} }, editableTrackerPolicy(db, scope))
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toMatchObject({ create: 'ask', delete: 'deny' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('can confirm just a destination without activating dormant folder or global grants after automatic mode ends', async () => {
    setSetting(db, 'tickets.mode', 'automatic')
    saveTrackerPolicy(db, null, { rules: { delete: 'allow' } })
    saveTrackerPolicy(db, scope, { rules: { conversation: 'allow' } })
    saveTrackerPolicy(db, OWN, { rules: { create: 'deny', update: 'deny', close: 'deny', comment: 'deny' } })
    const confirm = vi.fn(async () => true)
    const request = projectApproval(db, () => true, confirm)
    const args = { kind: 'Linear', destination: 'Demo team' }
    expect(await request(run.id, args)).toContain('ALLOW: Share conversation content, Delete tickets.')
    expect(await request(run.id, args)).toContain('DENY: Create tickets, Update tickets, Comment on tickets, Complete tickets.')
    expect(confirm).toHaveBeenCalledTimes(1)
    setSetting(db, 'tickets.mode', 'inherit')
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
    await expect(request(run.id, args)).rejects.toThrow('routine ticket actions')
  })

  it('asks about sharing and deletion after leaving automatic even with old grants', () => {
    saveTrackerPolicy(db, scope, { rules: { conversation: 'allow', delete: 'allow' }, destination: project.destination }, projectIdentity(FOLDER)!)
    setSetting(db, 'tickets.mode', 'automatic')
    expect(runTrackerGuidance(db, run.id)).toContain(allActions)
    setSetting(db, 'tickets.mode', 'ask')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toMatchObject({ conversation: 'ask', delete: 'ask' })
    expect(runTrackerGuidance(db, run.id)).not.toContain('ALLOW:')
  })

  it('binds a destination saved in Settings to the original folder and a verified launch', () => {
    const folder = join(FOLDER, 'automatic')
    mkdirSync(folder)
    const current = fixtureRun({ ...OWN, nativeRef: 'current' }, folder)
    setSetting(db, 'tickets.mode', 'automatic')
    saveEditedPolicy(db, { folder }, { destination: project.destination, rules: {} }, editableTrackerPolicy(db, { folder }))
    expect(runTrackerGuidance(db, current.id)).toContain(allActions)
    db.prepare('UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(current.id)
    const invalidated = runTrackerGuidance(db, current.id)
    expect(invalidated).toContain('Start a new session for automatic access')
    expect(invalidated).not.toContain('request_project_tracker_approval')
    expect(invalidated).not.toContain('ALLOW:')
    db.prepare('DELETE FROM tracker_run_folders WHERE run_id = ?').run(current.id)
    expect(runTrackerGuidance(db, current.id)).not.toContain('ALLOW:')
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
    const replacement = fixtureRun({ ...OWN, nativeRef: 'replacement' }, folder)
    expect(runTrackerGuidance(db, replacement.id)).not.toContain('ALLOW:')
    expect(runTrackerGuidance(db, replacement.id)).not.toContain('Demo team')
    expect(runTrackerGuidance(db, replacement.id)).toContain('request_project_tracker_approval')
  })

  it('requires approval per write in ask mode while preserving standing decisions for later', () => {
    saveTrackerPolicy(db, scope, { ...project, rules: { ...project.rules, comment: 'deny' } })
    setSetting(db, 'tickets.mode', 'ask')
    const policy = effectiveTrackerPolicy(db, FOLDER, OWN, run.id)
    expect(policy.rules).toEqual({ create: 'ask', update: 'ask', comment: 'deny', close: 'ask', conversation: 'deny', delete: 'deny' })
    expect(policy.standingRules).toMatchObject({ create: 'allow', comment: 'deny', close: 'allow' })
    expect(policy.perWriteApproval).toEqual(['create', 'update', 'comment', 'close', 'conversation', 'delete'])
    expect(runTrackerGuidance(db, run.id)).toContain('explicit approval before each ticket write or disclosure')
    expect(trackerGuidance(effectiveTrackerPolicy(db, '/different/project', null))).not.toContain('request_project_tracker_approval')
    setSetting(db, 'tickets.mode', 'inherit')
    expect(effectiveTrackerPolicy(db, FOLDER, OWN, run.id).rules).toEqual(policy.standingRules)
  })

  it('requires verification, any required shipping, and a tracker check when only completion is set', () => {
    setSetting(db, 'tickets.completion', 'verified')
    const policy = effectiveTrackerPolicy(db, FOLDER, OWN, run.id)
    expect(policy.rules.close).toBe('ask')
    expect(policy.mode).toBeUndefined()
    const guidance = runTrackerGuidance(db, run.id)
    expect(guidance).toContain('When the ticket mode and permissions allow closure, close only tickets associated with this work.')
    expect(guidance).toContain('verify the work is complete and, when the project requires shipping, verify it shipped')
    expect(guidance).toContain('Leave partial work open.')
    expect(guidance).toContain('After closing, check the tracker to confirm the ticket status.')
    expect(guidance).not.toContain('ALLOW:')
  })

  it.each([
    ['ask', 'ask', 'approve each close'],
    ['open', 'deny', 'Leave tickets open.'],
  ] as const)('applies completion %s independently of routine writes', (completion, decision, guidance) => {
    saveTrackerPolicy(db, scope, project)
    setSetting(db, 'tickets.completion', completion)
    const policy = effectiveTrackerPolicy(db, FOLDER, OWN, run.id)
    expect(policy.rules).toMatchObject({ create: 'allow', close: decision, update: 'ask' })
    expect(policy.standingRules.close).toBe('allow')
    expect(policy.perWriteApproval).toEqual(completion === 'ask' ? ['close'] : [])
    expect(runTrackerGuidance(db, run.id)).toContain(guidance)
    expect(trackerGuidance(effectiveTrackerPolicy(db, '/different/project', null))).toContain('Exclude completion from requests for standing project approval.')
  })

  it.each(['claude', 'gemini'] as const)('returns live preferences and Linear estimate guidance through MCP for %s', async (provider) => {
    const active = fixtureRun({ provider, nativeRef: 'tracker-preferences' })
    const noop = async () => ''
    const handlers = {
      start: noop, send: noop, wait: noop, read: noop, list: noop, cost: noop, notify: noop,
      trackerPolicy: (runId: string) => runTrackerGuidance(db, runId), live: async () => true,
    }
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: TRACKER_POLICY_TOOL, arguments: {} } }
    saveTrackerPolicy(db, scope, project)
    setSetting(db, 'tickets.mode', 'requested')
    const reply = await answerMcp(active.id, request, handlers, '0')
    for (const text of [
      'omit the optional `estimate` field entirely on the first attempt',
      'team estimates are disabled or unknown',
      'even if a template or workspace convention calls for it',
      'Never guess estimates or send the field',
      'Linear project',
      'use an authorized lookup of the returned issue ID for its UUID, identifier, title and URL',
      'Never copy session_cost output or post cost estimates to a tracker',
      'explicitly requests the ticket action',
    ]) expect(reply).toMatchObject({ result: { content: [{ text: expect.stringContaining(text) }] } })
    setSetting(db, 'tickets.mode', 'off')
    expect(runTrackerGuidance(db, active.id)).not.toContain('Linear project')
    expect(runTrackerGuidance(db, active.id)).not.toContain('use an authorized lookup')
    expect(await answerMcp(active.id, request, handlers, '0')).toMatchObject({ result: { content: [{ text: expect.stringContaining('DENY: Create tickets, Update tickets, Comment on tickets, Complete tickets') }] } })
    recordTrackerRefusal(db, provider, active.nativeRef!)
    expect(await answerMcp(active.id, request, handlers, '0')).toMatchObject({ result: { content: [{ text: expect.stringContaining('Project approval cannot clear a provider refusal') }] } })
  })

  it.each([
    ['tickets.mode', 'off', 'create'],
    ['tickets.completion', 'open', 'close'],
  ] as const)('blocks a standing approval that conflicts with %s', async (setting, value, action) => {
    saveTrackerPolicy(db, scope, project)
    setSetting(db, setting, value)
    const confirm = vi.fn(async () => true)
    const args = { kind: 'Linear', destination: 'Demo team', actions: [action] }
    await expect(projectApproval(db, () => true, confirm)(run.id, args)).rejects.toThrow()
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual(project)
  })

  it.each([
    ['tickets.mode', 'create'],
    ['tickets.completion', 'close'],
  ] as const)('rejects standing approval under %s Ask even when the project already allows the action', async (setting, action) => {
    saveTrackerPolicy(db, scope, project)
    setSetting(db, setting, 'ask')
    const confirm = vi.fn(async () => true)
    const args = { kind: 'Linear', destination: 'Demo team', actions: [action] }
    await expect(projectApproval(db, () => true, confirm)(run.id, args)).rejects.toThrow('per-write approval')
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual(project)
  })

  it('rejects a mixed request for per-write and standing approval and permits a request for eligible actions', async () => {
    saveTrackerPolicy(db, scope, project)
    setSetting(db, 'tickets.completion', 'ask')
    const confirm = vi.fn(async () => true)
    const request = projectApproval(db, () => true, confirm)
    const args = { kind: 'Linear', destination: 'Demo team', actions: ['update', 'close'] }
    await expect(request(run.id, args)).rejects.toThrow('per-write approval')
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual(project)

    const guidance = await request(run.id, { ...args, actions: ['update'] })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('• Update tickets'), undefined)
    expect(guidance).toContain('ASK: Complete tickets.')
    expect(trackerPolicy(db, scope).rules.update).toBe('allow')
  })

  it.each(['ask', 'open'] as const)('protects inherited grants hidden by completion %s when saving a first destination', async (completion) => {
    saveTrackerPolicy(db, null, { rules: { close: 'allow' } })
    setSetting(db, 'tickets.completion', completion)
    const confirm = vi.fn(async () => true)
    const args = { kind: 'Linear', destination: 'Demo team', actions: ['create'] }
    await expect(projectApproval(db, () => true, confirm)(run.id, args)).rejects.toThrow('Settings')
    expect(confirm).not.toHaveBeenCalled()
    expect(trackerPolicy(db, scope)).toEqual({ rules: {} })
  })

  it('invalidates a standing approval dialog when preferences change during review', async () => {
    const approve = projectApproval(db, () => true, async () => {
      setSetting(db, 'tickets.completion', 'ask')
      return true
    })
    await expect(approve(run.id, { kind: 'Linear', destination: 'Demo team', actions: ['close'] })).rejects.toThrow('settings changed')
    expect(trackerPolicy(db, scope)).toEqual({ rules: {} })
  })
})
