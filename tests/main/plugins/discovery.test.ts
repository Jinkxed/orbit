// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sample from '../../../examples/session-shortcut/manifest.json'
import * as trust from '../../../src/main/plugins/repositoryTrust'
import { discover } from '../../../src/main/plugins/connections'
import { officialPluginState } from '../../../src/main/plugins/discovery'
import { rollbackRelease, withRelease } from '../../../src/main/plugins/lifecycle'
import { profilePayload } from '../../../src/main/plugins/profilePayload'
import { ReadDenied } from '../../../src/main/plugins/profiles'
import { openDb } from '../../../src/main/store/db'
import { PluginStore, type PluginInstallation, type VerifiedBundle } from '../../../src/main/store/plugins'
import { officialPlugins } from '../../../src/shared/plugins/catalog'
import { pluginKey } from '../../../src/shared/plugins/install'
import { ORBIT_PLUGIN_API_VERSION, parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import { connector } from './sampleConnector'

const { source } = officialPlugins[0]
const key = pluginKey(source)
const manifest = parseManifest({ ...sample, id: source.pluginId, grants: PROJECT_GRANTS, connector }, ORBIT_PLUGIN_API_VERSION)
const active: VerifiedBundle = {
  source, manifest, publisher: 'fixture', repository: 'fixture/plugins',
  url: 'https://github.com/fixture/plugins/releases/tag/v1.0.0', tag: 'v1.0.0', digest: 'a'.repeat(64),
}
const approved: PluginInstallation = { ...withRelease(undefined, active), approval: { kind: 'signed' } }
let db: ReturnType<typeof openDb>
let store: PluginStore
let root: string

beforeEach(() => {
  db = openDb(':memory:')
  root = mkdtempSync(join(tmpdir(), 'orbit-discovery-'))
  vi.stubEnv('ORBIT_HOME', root)
  store = new PluginStore(db, join(root, 'plugins'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  db.close()
  rmSync(root, { force: true, recursive: true })
})

function signApproval() {
  const directory = join(root, 'connector-trust')
  mkdirSync(directory)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const payload = Buffer.from(JSON.stringify([profilePayload, key, active.manifest.grants, active.manifest.connector]))
  const proof = join(directory, createHash('sha256').update(payload).digest('hex') + '.sig')
  writeFileSync(join(directory, 'reviewer.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  writeFileSync(proof, sign(null, payload, privateKey))
  return proof
}

describe('official plugin discovery', () => {
  it('uses one keyed installation read on a fresh profile and skips reads for noncatalog identities', () => {
    const get = vi.spyOn(store, 'get')
    const prepare = vi.spyOn(db, 'prepare')
    const list = vi.spyOn(store, 'list')
    const read = vi.spyOn(store, 'read')
    const hasData = vi.spyOn(store, 'hasSavedConnectorData')
    expect(officialPluginState(store, source)).toBe('available')
    expect(officialPluginState(store, { ...source, ownerId: '123' })).toBe('available')
    expect(get.mock.calls).toEqual([[key]])
    expect(prepare.mock.calls).toEqual([['SELECT state FROM plugin_installations WHERE plugin_id = ?']])
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(hasData).not.toHaveBeenCalled()
  })

  it('ignores private releases and verifies the entire source of the keyed row', () => {
    store.save(withRelease(undefined, { ...active, privateRelease: true }))
    expect(officialPluginState(store, source)).toBe('available')
    for (const spoof of [{ ...source, repositoryId: '123' }, { ...source, ownerId: '123' }, { ...source, pluginId: 'sample' }]) {
      const malicious = withRelease(undefined, { ...active, source: spoof })
      db.prepare('UPDATE plugin_installations SET state = ? WHERE plugin_id = ?').run(JSON.stringify(malicious), key)
      expect(officialPluginState(store, source)).toBe('available')
      expect(officialPluginState(store, spoof)).toBe('available')
    }
    const wrongManifest = { ...active, manifest: { ...manifest, id: 'sample' } }
    store.save(withRelease(undefined, wrongManifest))
    expect(officialPluginState(store, source)).toBe('available')
  })

  it('reflects updates, rollback, disable, revoked approval and removal from current state', () => {
    const proof = signApproval()
    store.save(withRelease(undefined, active))
    expect(officialPluginState(store, source)).toBe('setup')
    store.save(approved)
    expect(officialPluginState(store, source)).toBe('enabled')
    const update = { ...active, manifest: { ...manifest, version: '1.1.0' }, digest: 'b'.repeat(64), tag: 'v1.1.0' }
    const upgraded = withRelease(approved, update)
    store.save(upgraded)
    expect(officialPluginState(store, source)).toBe('enabled')
    const rolledBack = rollbackRelease(upgraded, active)
    store.save(rolledBack)
    expect(officialPluginState(store, source)).toBe('enabled')

    const changedManifest = { ...update.manifest, connector: { ...connector, origin: 'https://other.example.org' } }
    const changed = withRelease(rolledBack, { ...update, manifest: changedManifest })
    store.save(changed)
    expect(officialPluginState(store, source)).toBe('setup')
    const needsReview = rollbackRelease(changed, active)
    store.save(needsReview)
    expect(officialPluginState(store, source)).toBe('setup')

    const validate = vi.spyOn(trust, 'approvalStatus')
    store.save({ ...rolledBack, enabled: false })
    for (let i = 0; i < 5; i++) expect(officialPluginState(store, source)).toBe('disabled')
    store.save({ ...rolledBack, enabled: false, approval: { kind: 'revoked' } })
    expect(officialPluginState(store, source)).toBe('revoked')
    expect(validate).not.toHaveBeenCalled()
    store.save(rolledBack)
    unlinkSync(proof)
    expect(officialPluginState(store, source)).toBe('setup')
    const revoked: PluginInstallation = { ...rolledBack, approval: { kind: 'revoked' } }
    store.save(withRelease(revoked, update))
    expect(officialPluginState(store, source)).toBe('revoked')
    store.remove(key)
    expect(officialPluginState(store, source)).toBe('available')
  })

  it('leaves account verification to activation, even after an account change or a denial', async () => {
    signApproval()
    store.save(approved)
    const connect = vi.fn(async () => ({ workspaceId: 'test', userId: 'first', workspaceSlug: 'test' }))
    const factory = vi.fn(() => ({ connect, verify: vi.fn(async () => {}), read: vi.fn(), contextReader: vi.fn() }))
    const host = { db, connector: factory, rows: () => [], binary: async () => null }
    const access = { choose: vi.fn(async () => 0), reload: vi.fn() }
    const signal = new AbortController().signal
    const open = () => discover(host, access, key, connector, signal, () => {}, false)
    const assertDiscovery = () => {
      const prepare = vi.spyOn(db, 'prepare')
      const providerCalls = factory.mock.calls.length
      try {
        expect(officialPluginState(store, source)).toBe('enabled')
        expect(prepare.mock.calls).toEqual([['SELECT state FROM plugin_installations WHERE plugin_id = ?']])
        expect(factory).toHaveBeenCalledTimes(providerCalls)
      } finally {
        prepare.mockRestore()
      }
    }

    assertDiscovery()
    const first = await open()
    expect(first?.identity.userId).toBe('first')
    connect.mockResolvedValue({ workspaceId: 'test', userId: 'second', workspaceSlug: 'test' })
    const second = await open()
    expect(second?.identity.userId).toBe('second')
    expect(access.choose).toHaveBeenCalledOnce()
    expect(() => first?.check()).toThrow('denied')
    assertDiscovery()

    connect.mockRejectedValueOnce(new ReadDenied())
    await expect(open()).rejects.toThrow('denied')
    assertDiscovery()
  })
})
