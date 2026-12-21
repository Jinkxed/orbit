// @vitest-environment node
import { connector } from './sampleConnector'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubPlugins } from '../../../src/main/plugins/github'
import { deferred } from '../../deferred'
import { pluginKey } from '../../../src/shared/plugins/install'
import { PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import { publicRef } from '../../../src/main/plugins/cards'
import { projectRecords } from '../../../src/main/plugins/records'
import { createRepositoryTrust } from '../../../src/main/plugins/repositoryTrust'
import { PluginInstaller } from '../../../src/main/plugins/install'
import { openDb } from '../../../src/main/store/db'
import { installationRevision, PluginStore } from '../../../src/main/store/plugins'
import { releaseFixture, sampleFiles, TAG_URL, zipFiles } from './releaseFixture'

let root: string
let fixture: ReturnType<typeof releaseFixture>
let db: ReturnType<typeof openDb> | undefined
let store: PluginStore
let installer: PluginInstaller
const ID = '31:73:session-shortcut'
const current = () => true
const owner = {}
const url = (version: string) => TAG_URL + 'v' + version
const changed = vi.fn()
const directory = () => join(root, 'plugins')
let trust: ReturnType<typeof testTrust>
let locked: boolean
let signed: boolean
const encrypt = vi.fn(async (text: string) => Buffer.from(text))
const decrypt = vi.fn(async (bytes: Buffer) => {
  if (locked) throw new Error('safeStorage.decryptStringAsync is temporarily unavailable.')
  return bytes.toString()
})

function testTrust(policyPayload = 'policy') {
  return {
    ...createRepositoryTrust({
      policyPayload,
      profileIdentity: () => ({ uid: 99, path: root, fileId: 'directory', birthTime: 'creation' }),
      verifySigned: verifySignedApproval,
      storage: { available: async () => true, encrypt, decrypt },
    }),
    verifySignedApproval,
  }
}

function verifySignedApproval() {
  if (!signed) throw new Error('Missing independent proof')
}

function connectorRelease(version: string, overrides: Record<string, unknown> = {}) {
  return fixture.put(version, zipFiles(sampleFiles(version, { connector, grants: PROJECT_GRANTS, ...overrides })))
}

function row() {
  return store.list()[0]!
}

function restart() {
  db?.close()
  db = openDb(join(root, 'orbit.db'))
  store = new PluginStore(db, directory())
  installer = new PluginInstaller(store, new GitHubPlugins(fixture.request), changed, trust)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-install-'))
  fixture = releaseFixture()
  fixture.put('1.0.0')
  fixture.put('1.1.0')
  fixture.put('1.2.0')
  changed.mockReset()
  encrypt.mockClear()
  decrypt.mockClear()
  locked = false
  signed = false
  trust = testTrust()
  restart()
})
afterEach(() => {
  db?.close()
  db = undefined
  rmSync(root, { force: true, recursive: true })
})

async function apply(version: string, context = owner) {
  const preview = await installer.inspect(context, url(version))
  return installer.confirm(context, preview.token, current)
}

describe('verified plugin installation', () => {
  it('lists without network, installs only after review, updates and rolls back in the same database', async () => {
    expect(await installer.list()).toEqual([])
    expect(fixture.calls).toEqual([])
    const preview = await installer.inspect(owner, url('1.0.0'))
    expect(await installer.list()).toEqual([])
    expect(preview.action).toBe('install')
    await expect(installer.confirm({}, preview.token, current)).rejects.toThrow('Review')
    expect((await installer.confirm(owner, preview.token, current))[0]).toMatchObject({
      manifest: { version: '1.0.0' }, hasSavedConnectorData: false,
    })
    expect((await apply('1.1.0'))[0]?.rollbackVersion).toBe('1.0.0')
    restart()
    const [rolledBack] = await installer.rollback(ID, current)
    expect(rolledBack?.manifest.version).toBe('1.0.0')
    expect(rolledBack?.rollbackVersion).toBeNull()
    expect((await installer.view(ID)).code.toString()).toContain('1.0.0')
    expect(readdirSync(directory())).toHaveLength(1)
  })

  it('binds private approval to the CLI identity and release and keeps working offline', async () => {
    const account = { id: 17, login: 'reviewer' }
    const cli = vi.fn(async (path: string) => {
      if (path === '/user') return Buffer.from(JSON.stringify(account))
      const response = await fixture.request('https://api.github.com' + path)
      if (!response.ok) throw new Error('No repository access')
      return Buffer.from(await response.arrayBuffer())
    })
    fixture.state.private = true
    installer = new PluginInstaller(store, new GitHubPlugins(() => { throw new Error('Unexpected anonymous request') }, cli), changed)
    const inspect = (version: string) => installer.inspect(owner, url(version), undefined, current, true)
    const tag = 'session-shortcut-v1.1.0'
    fixture.put('1.1.0', undefined, tag)
    const confirm = (token: string) => installer.confirm(owner, token, current)
    const first = await inspect('1.0.0')
    expect(first.account).toBe('reviewer')
    expect(cli.mock.calls.map(([path]) => path)).toContain('/repos/fixture-owner/session-shortcut/releases/assets/100')
    account.id++
    await expect(confirm(first.token)).rejects.toThrow('account changed')
    expect(store.list()).toEqual([])
    await confirm((await inspect('1.0.0')).token)
    expect(JSON.stringify(store.list())).not.toContain('reviewer')
    const replaced = await inspect('1.1.0')
    fixture.state.releaseId++
    await expect(confirm(replaced.token)).rejects.toThrow('release changed')
    const denied = await inspect('1.1.0')
    fixture.state.failure = 404
    await expect(confirm(denied.token)).rejects.toThrow('No repository access')
    expect((await installer.view(ID)).code.toString()).toContain('1.0.0')
    fixture.state.failure = 0
    const scoped = await installer.inspect(owner, TAG_URL + tag, ID, current, true)
    await confirm(scoped.token)
    cli.mockClear().mockRejectedValue(new Error('offline'))
    await installer.rollback(ID, current)
    expect((await installer.view(ID)).code.toString()).toContain('1.0.0')
    expect(cli).not.toHaveBeenCalled()
  })

  it('keeps disabled updates dormant and preserves the last working archive', async () => {
    await apply('1.0.0')
    await installer.setEnabled(ID, false, current)
    await apply('1.1.0')
    const [dormant] = await apply('1.2.0')
    expect(dormant).toMatchObject({ enabled: false, rollbackVersion: '1.0.0', manifest: { version: '1.2.0' } })
    await expect(installer.view(ID)).rejects.toThrow('disabled')
    const [rolledBack] = await installer.rollback(ID, current)
    expect(rolledBack).toMatchObject({ enabled: false, manifest: { version: '1.0.0' } })
    await installer.setEnabled(ID, true, current)
    expect((await installer.view(ID)).code.toString()).toContain('1.0.0')
    await installer.remove(ID, current)
    expect(await installer.list()).toEqual([])
    expect(readdirSync(directory())).toEqual([])
    const preview = await installer.inspect(owner, url('1.0.0'))
    expect(preview.action).toBe('install')
  })

  it('blocks publisher transfers, mismatched update targets, and replaced bytes at the same version', async () => {
    await apply('1.0.0')
    fixture.state.ownerId = 99
    await expect(installer.inspect(owner, url('1.1.0'))).rejects.toThrow('publisher conflicts')
    fixture.state.ownerId = 73
    await expect(installer.inspect(owner, url('1.1.0'), 'another')).rejects.toThrow('plugin being updated')
    const installed = await installer.inspect(owner, url('1.0.0'))
    expect(installed.action).toBe('installed')
    fixture.put('1.0.0', zipFiles({ ...sampleFiles(), 'view.js': '/* new bytes */' }))
    await expect(installer.inspect(owner, url('1.0.0'))).rejects.toThrow('bytes changed')
  })

  it('rejects cancelled, stale, and republished reviews and serializes conflicting confirmations', async () => {
    const cancelled = await installer.inspect(owner, url('1.0.0'))
    installer.cancel(owner)
    await expect(installer.confirm(owner, cancelled.token, current)).rejects.toThrow('Review')
    let frameCurrent = true
    const stale = await installer.inspect(owner, url('1.0.0'), undefined, () => frameCurrent)
    frameCurrent = false
    await expect(installer.confirm(owner, stale.token, current)).rejects.toThrow('review expired')
    const republished = await installer.inspect(owner, url('1.0.0'))
    fixture.put('1.0.0', zipFiles({ ...sampleFiles(), 'view.js': '/* republished */' }))
    await expect(installer.confirm(owner, republished.token, current)).rejects.toThrow('GitHub release changed')
    const other = {}
    const a = await installer.inspect(owner, url('1.0.0'))
    const b = await installer.inspect(other, url('1.1.0'))
    const result = await Promise.allSettled([installer.confirm(owner, a.token, current), installer.confirm(other, b.token, current)])
    expect(result.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect((await installer.list())[0]?.manifest.version).toBe('1.0.0')
  })

  it('keeps the prior bundle if committing the staged update fails', async () => {
    await apply('1.0.0')
    const save = vi.spyOn(store, 'save').mockImplementationOnce(() => { throw new Error('synthetic interrupted switch') })
    await expect(apply('1.1.0')).rejects.toThrow('interrupted switch')
    expect((await installer.list())[0]?.manifest.version).toBe('1.0.0')
    expect(readdirSync(directory())).toHaveLength(2)
    save.mockRestore()
    restart()
    expect((await installer.list())[0]?.manifest.version).toBe('1.0.0')
    expect(readdirSync(directory())).toHaveLength(1)
  })

  it('recovers across orphan staging and a corrupt active archive after switching', async () => {
    await apply('1.0.0')
    const failed = fixture.put('1.2.0')
    store.stage(failed.digest, failed.bytes)
    writeFileSync(join(directory(), 'stage-00000000-0000-0000-0000-000000000000'), 'partial')
    restart()
    expect((await installer.list())[0]?.manifest.version).toBe('1.0.0')
    expect(readdirSync(directory())).toHaveLength(1)
    await apply('1.1.0')
    const [state] = store.list()
    const active = join(directory(), state!.active.digest + '.zip')
    expect(readFileSync(active).length).toBeGreaterThan(0)
    writeFileSync(active, 'corrupt')
    restart()
    expect((await installer.list())[0]).toMatchObject({ manifest: { version: '1.0.0' }, rollbackVersion: null })
    expect(readdirSync(directory())).toHaveLength(1)
  })
})

describe('connector repository trust in Settings', () => {
  const local = async (version = '1.0.0') => {
    const preview = await installer.inspect(owner, url(version))
    return installer.confirm(owner, preview.token, current, 'local')
  }
  const installedReview = () => installer.reviewInstalled(owner, ID, current)

  beforeEach(() => {
    connectorRelease('1.0.0')
    connectorRelease('1.1.0')
  })

  it('requires explicit consent, rejects cancelled, expired and replayed reviews, and returns only display status', async () => {
    const unapproved = await installer.inspect(owner, url('1.0.0'))
    expect(unapproved.trust).toEqual({ status: 'required', changes: [] })
    await expect(installer.confirm(owner, unapproved.token, current)).rejects.toThrow('approval method')
    expect(store.list()).toEqual([])
    const cancelled = await installer.inspect(owner, url('1.0.0'))
    installer.cancel(owner)
    await expect(installer.confirm(owner, cancelled.token, current, 'local')).rejects.toThrow('Review')
    const expired = await installer.inspect(owner, url('1.0.0'))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000)
    try {
      await expect(installer.confirm(owner, expired.token, current, 'local')).rejects.toThrow('Review')
    } finally {
      clock.mockRestore()
    }
    const approved = await installer.inspect(owner, url('1.0.0'))
    await expect(installer.confirm({}, approved.token, current, 'local')).rejects.toThrow('Review')
    const [display] = await installer.confirm(owner, approved.token, current, 'local')
    expect(display?.trust).toEqual({ status: 'local', changes: [] })
    expect(row().approval).toMatchObject({ kind: 'local', seal: expect.any(String) })
    expect(JSON.stringify(display)).not.toContain('seal')
    await expect(installer.confirm(owner, approved.token, current, 'local')).rejects.toThrow('Review')
  })

  it('requires independent proof only for the signed choice and prevents its reuse after revoke', async () => {
    const preview = await installer.inspect(owner, url('1.0.0'))
    await expect(installer.confirm(owner, preview.token, current, 'signed')).rejects.toThrow('Missing independent proof')
    expect(store.list()).toEqual([])
    signed = true
    const withoutChoice = await installer.inspect(owner, url('1.0.0'))
    await expect(installer.confirm(owner, withoutChoice.token, current)).rejects.toThrow('approval method')
    const next = await installer.inspect(owner, url('1.0.0'))
    await expect(installer.confirm(owner, next.token, current, 'signed')).resolves.toMatchObject([{ trust: { status: 'signed' } }])
    expect(row().approval).toEqual({ kind: 'signed' })
    await installer.revokeTrust(ID, current)
    expect((await installer.list())[0]?.trust?.status).toBe('revoked')
    expect(encrypt).not.toHaveBeenCalled()
  })

  it.each(['ownerId', 'repositoryId'] as const)('rejects a changed GitHub %s at confirmation and at update review', async key => {
    const preview = await installer.inspect(owner, url('1.0.0'))
    fixture.state[key]++
    await expect(installer.confirm(owner, preview.token, current, 'local')).rejects.toThrow('GitHub release changed')
    expect(store.list()).toEqual([])
    await local()
    fixture.state[key]++
    await expect(installer.inspect(owner, url('1.1.0'), ID)).rejects.toThrow('publisher conflicts')
  })

  it('keeps approval and data when upgrading a profile keyed by manifest ID alone', async () => {
    await local()
    const account = { workspaceId: 'workspace', userId: 'me' }
    db!.prepare('UPDATE plugin_installations SET plugin_id=? WHERE plugin_id=?').run('session-shortcut', ID)
    db!.prepare('INSERT INTO plugin_records VALUES(?,?,?,?,?,?)')
      .run('session-shortcut', ID, 'workspace', 'me', 7, JSON.stringify({ book: { entries: {} } }))
    restart()
    expect((await installer.list())[0]?.trust?.status).toBe('local')
    expect(trust.requireApproval(db!, ID)).toBeTruthy()
    expect(projectRecords(db!, ID, account).current().revision).toBe(7)
    await installer.remove(ID, current, true)
    db!.prepare('UPDATE plugin_retained_records SET plugin_id=? WHERE source=?').run('session-shortcut', ID)
    restart()
    await local()
    expect(projectRecords(db!, ID, account).current().revision).toBe(7)
    await installer.remove(ID, current, false)
    expect(projectRecords(db!, ID, account).current().revision).toBe(0)
  })

  it('isolates sibling plugins across consent, updates, recovery, rollback and removal', async () => {
    const other = '31:73:other'
    const publish = (id: string, version: string) => {
      const tag = id + '-v' + version
      fixture.put(version, zipFiles(sampleFiles(version, { id, connector, grants: PROJECT_GRANTS })), tag)
      return TAG_URL + tag
    }
    const first = await installer.inspect(owner, publish('session-shortcut', '1.0.0'))
    await installer.confirm(owner, first.token, current, 'local')
    const original = row()
    const sibling = publish('other', '1.0.0')
    await expect(installer.inspect(owner, sibling, ID)).rejects.toThrow('plugin being updated')
    const review = await installer.inspect(owner, sibling)
    expect(review).toMatchObject({ action: 'install', trust: { status: 'required' } })
    await installer.confirm(owner, review.token, current, 'local')
    expect(store.list()).toHaveLength(2)
    expect(trust.requireApproval(db!, ID)).not.toBe(trust.requireApproval(db!, other))
    const account = { workspaceId: 'workspace', userId: 'me' }
    for (const source of [ID, other]) {
      projectRecords(db!, source, account).save({ revision: 0, book: { entries: {} } }, new Set(), new Map())
    }
    const next = await installer.inspect(owner, publish('session-shortcut', '1.1.0'), ID)
    await installer.confirm(owner, next.token, current)
    await installer.revokeTrust(other, current)
    await installer.setEnabled(other, false, current)
    restart()
    expect((await installer.list()).find(p => pluginKey(p.source) === ID)).toMatchObject({
      enabled: true, rollbackVersion: '1.0.0', manifest: { version: '1.1.0' }, trust: { status: 'local' },
    })
    await installer.rollback(ID, current)
    await expect(installer.view(other)).rejects.toThrow('disabled')
    await installer.setEnabled(other, true, current)
    expect(() => trust.requireApproval(db!, other)).toThrow('denied')
    await installer.remove(other, current, false)
    expect(projectRecords(db!, other, account).current().revision).toBe(0)
    expect(projectRecords(db!, ID, account).current().revision).toBe(1)
    expect(store.list()).toEqual([original])
    expect((await installer.view(ID)).code.toString()).toContain('1.0.0')
    expect(readdirSync(directory())).toHaveLength(1)
  })

  it('distinguishes the same manifest ID from another repository without accepting it as an update', async () => {
    await local()
    fixture.state.repositoryId = 42
    await expect(installer.inspect(owner, url('1.0.0'), ID)).rejects.toThrow('publisher conflicts')
    const preview = await installer.inspect(owner, url('1.0.0'))
    expect(preview).toMatchObject({ action: 'install', trust: { status: 'required' } })
    await installer.confirm(owner, preview.token, current, 'local')
    await installer.remove('42:73:session-shortcut', current)
    expect((await installer.view(ID)).source.repositoryId).toBe('31')
    expect(trust.requireApproval(db!, ID)).toBeTruthy()
  })

  it('keeps exactly one seal through updates and recovery, and preserves revoke on rollback', async () => {
    await local()
    const before = row()
    const update = await installer.inspect(owner, url('1.1.0'), ID)
    await expect(installer.confirm(owner, update.token, current, 'local')).rejects.toThrow('approval method')
    await apply('1.1.0')
    expect(row().approval).toEqual(before.approval)
    writeFileSync(join(directory(), row().active.digest + '.zip'), 'corrupt')
    restart()
    expect((await installer.list())[0]).toMatchObject({ manifest: { version: '1.0.0' }, trust: { status: 'local' } })
    expect(row().approval).toEqual(before.approval)
    await apply('1.1.0')
    await installer.revokeTrust(ID, current)
    restart()
    expect((await installer.rollback(ID, current))[0]?.trust?.status).toBe('revoked')
    expect(row().approval).toEqual({ kind: 'revoked' })
    expect(encrypt).toHaveBeenCalledTimes(1)
  })

  it('rechecks a stored plugin review after revision changes and while a concurrent revoke completes', async () => {
    await local()
    const stale = await installedReview()
    await installer.setEnabled(ID, false, current)
    await installer.setEnabled(ID, true, current)
    await expect(installer.confirm(owner, stale.token, current, 'local')).rejects.toThrow('installation changed')
    const fresh = await installedReview()
    expect(fresh).toMatchObject({ action: 'review', publisher: 'fixture-owner', manifest: { connector, grants: PROJECT_GRANTS } })
    const sealing = deferred()
    const resume = deferred()
    encrypt.mockImplementationOnce(async text => {
      sealing.resolve()
      await resume.promise
      return Buffer.from(text)
    })
    const confirming = installer.confirm(owner, fresh.token, current, 'local')
    await sealing.promise
    const revoking = installer.revokeTrust(ID, current)
    try {
      await expect(revoking).resolves.toMatchObject([{ trust: { status: 'revoked' } }])
    } finally {
      resume.resolve()
    }
    await expect(confirming).rejects.toThrow('installation changed')
    expect(row().approval).toEqual({ kind: 'revoked' })
  })

  it('cancels a local confirmation while the Keychain request is pending', async () => {
    const review = await installer.inspect(owner, url('1.0.0'))
    const sealing = deferred()
    const resume = deferred()
    encrypt.mockImplementationOnce(async text => {
      sealing.resolve()
      await resume.promise
      return Buffer.from(text)
    })
    const confirming = installer.confirm(owner, review.token, current, 'local')
    await sealing.promise
    installer.cancel(owner)
    resume.resolve()
    await expect(confirming).rejects.toThrow()
    expect(store.list()).toEqual([])
    expect(decrypt).not.toHaveBeenCalled()
  })

  it('reverifies stored archive bytes before saving an installed approval', async () => {
    await local()
    await installer.revokeTrust(ID, current)
    const preview = await installedReview()
    writeFileSync(join(directory(), row().active.digest + '.zip'), 'corrupt')
    await expect(installer.confirm(owner, preview.token, current, 'local')).rejects.toThrow('SHA-256')
    expect(row().approval).toEqual({ kind: 'revoked' })
  })

  it('publishes neither an installation nor new cached approval on a failed SQLite save', async () => {
    await local()
    await installer.revokeTrust(ID, current)
    const before = row()
    const revision = installationRevision(db!, ID)
    changed.mockClear()
    db!.exec("CREATE TRIGGER reject_save BEFORE UPDATE ON plugin_installations BEGIN SELECT RAISE(ABORT, 'synthetic save failure'); END")
    const preview = await installedReview()
    await expect(installer.confirm(owner, preview.token, current, 'local')).rejects.toThrow('synthetic save failure')
    expect(row()).toEqual(before)
    expect(installationRevision(db!, ID)).toBe(revision)
    expect((await installer.list())[0]?.trust?.status).toBe('revoked')
    expect(changed).not.toHaveBeenCalled()
    expect(decrypt).toHaveBeenCalledTimes(1)
  })

  it('explains a changed policy while keeping the decision through an ordinary update', async () => {
    await local()
    const before = row()
    trust = testTrust('changed policy')
    restart()
    const expected = { status: 'required', changes: ['Orbit connector policy changed.'] }
    expect((await installer.list())[0]?.trust).toEqual(expected)
    const display = await installer.inspect(owner, url('1.1.0'))
    expect(display.trust).toEqual(expected)
    await installer.confirm(owner, display.token, current)
    expect(row().approval).toEqual(before.approval)
    expect((await installer.list())[0]?.trust).toEqual(expected)
    const preview = await installedReview()
    expect((await installer.confirm(owner, preview.token, current, 'local'))[0]?.trust?.status).toBe('local')
  })

  it('requires new consent when an update adds connector grants and rejects unsupported grants', async () => {
    fixture.put('1.0.0')
    await apply('1.0.0')
    signed = true
    const preview = await installer.inspect(owner, url('1.1.0'))
    const expected = { status: 'required', changes: ['Connector permissions changed.'] }
    expect(preview.trust).toEqual(expected)
    expect((await installer.confirm(owner, preview.token, current))[0]?.trust).toEqual(expected)
    connectorRelease('1.2.0', { grants: ['connectors.write'] })
    await expect(installer.inspect(owner, url('1.2.0'))).rejects.toThrow('Unsupported plugin grants')
  })

  it('restores the same saved seal after temporary Keychain unavailability without resealing', async () => {
    await local()
    const before = row()
    restart()
    locked = true
    expect((await installer.list())[0]?.trust).toEqual({ status: 'required', changes: ['Unlock Keychain and try again.'] })
    locked = false
    const results = await Promise.all([installer.retryTrust(ID, current), installer.retryTrust(ID, current)])
    expect(results.map(([plugin]) => plugin?.trust?.status)).toEqual(['local', 'local'])
    expect(decrypt).toHaveBeenCalledTimes(3)
    expect(row()).toEqual(before)
    expect(encrypt).toHaveBeenCalledTimes(1)
  })

  it.each([
    { transition: 'update', retain: true },
    { transition: 'update', retain: false },
    { transition: 'rollback', retain: true },
    { transition: 'rollback', retain: false },
  ])('requires a removal choice after a grantless $transition (retain=$retain)', async ({ transition, retain }) => {
    const connectorVersion = transition === 'update' ? '1.0.0' : '1.1.0'
    if (transition === 'update') {
      fixture.put('1.1.0')
      await local()
    } else {
      fixture.put('1.0.0')
      await apply('1.0.0')
      await apply('1.1.0')
      const preview = await installedReview()
      signed = true
      await installer.confirm(owner, preview.token, current, 'signed')
    }
    const source = pluginKey(row().active.source)
    const link = {
      primary: '11111111-1111-4111-8111-111111111111', directProjectId: null,
      related: [], source: 'manual', order: 10, revision: 1,
    }
    const accounts = ['first', 'second'].map(userId => {
      const records = projectRecords(db!, source, { workspaceId: 'workspace', userId })
      const ref = publicRef(source, `run:${userId}`)
      records.save({ revision: 0, book: { entries: { [ref]: link } } }, new Set([ref]), new Map())
      return { records, ref }
    })

    const [grantless] = transition === 'update' ? await apply('1.1.0') : await installer.rollback(ID, current)
    expect(grantless?.manifest.grants).toBeUndefined()
    expect(grantless?.hasSavedConnectorData).toBe(true)
    await expect(installer.remove(ID, current)).rejects.toThrow('Choose whether to keep or erase')
    expect((await installer.list())[0]?.hasSavedConnectorData).toBe(true)
    for (const { records, ref } of accounts) expect(records.current().book.entries[ref]).toEqual(link)

    expect(await installer.remove(ID, current, retain)).toEqual([])
    const [reinstalled] = await local(connectorVersion)
    expect(reinstalled?.hasSavedConnectorData).toBe(retain)
    for (const { records, ref } of accounts) expect(records.current().book.entries[ref]).toEqual(retain ? link : undefined)
  })

  it.each(['records', 'launches'])('offers and honors erase after reinstall without grants (%s)', async kind => {
    await local()
    const records = projectRecords(db!, ID, { workspaceId: 'team', userId: 'me' })
    db!.exec("INSERT INTO runs(id,instruction,provider,status) VALUES('run','keep this conversation','codex','idle')")
    if (kind === 'records') {
      records.save({ revision: 0, book: { entries: {} }, preferences: { pinned: true } }, new Set(), new Map())
    } else {
      db!.prepare("INSERT INTO plugin_launches(plugin_id,source,run_id,workspace,account,started_at) VALUES(?,?,'run','team','me',1)").run(ID, ID)
    }
    await installer.remove(ID, current, true)
    fixture.put('1.1.0')
    const [basic] = await apply('1.1.0')
    expect(basic?.manifest.grants).toBeUndefined()
    expect(basic?.hasSavedConnectorData).toBe(true)
    await expect(installer.remove(ID, current)).rejects.toThrow('Choose whether to keep or erase')
    await installer.remove(ID, current, false)
    expect((await local())[0]?.hasSavedConnectorData).toBe(false)
    expect(records.current().revision).toBe(0)
    expect(db!.prepare('SELECT 1 FROM plugin_launches WHERE source=?').get(ID)).toBeUndefined()
    expect(db!.prepare('SELECT source FROM plugin_erased WHERE source=?').get(ID)?.source).toBe(ID)
    expect(db!.prepare("SELECT instruction FROM runs WHERE id='run'").get()?.instruction).toBe('keep this conversation')
  })

  it.each([false, true])('forgets approval on removal with retain=%s', async retain => {
    await local()
    await installer.remove(ID, current, retain)
    expect(store.list()).toEqual([])
    const preview = await installer.inspect(owner, url('1.0.0'))
    expect(preview.trust).toEqual({ status: 'required', changes: [] })
    await expect(installer.confirm(owner, preview.token, current)).rejects.toThrow('approval method')
  })
})
