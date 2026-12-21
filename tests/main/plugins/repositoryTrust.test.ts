// @vitest-environment node
import { connector } from './sampleConnector'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profilePayload } from '../../../src/main/plugins/profilePayload'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sample from '../../../examples/session-shortcut/manifest.json'
import { deferred } from '../../deferred'
import { createRepositoryTrust, requireApproval } from '../../../src/main/plugins/repositoryTrust'
import { openDb } from '../../../src/main/store/db'
import { installationRevision, PluginStore, type PluginInstallation, type VerifiedBundle } from '../../../src/main/store/plugins'
import { pluginKey } from '../../../src/shared/plugins/install'
import { parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'

const bundle: VerifiedBundle = {
  source: { repositoryId: '123', ownerId: '456', pluginId: 'connector' },
  repository: 'owner/connector',
  publisher: 'owner',
  url: 'https://github.com/owner/connector',
  manifest: parseManifest({ ...sample, id: 'connector', connector, grants: PROJECT_GRANTS }, '0.0.1'),
  tag: 'v1.0.0',
  digest: 'a'.repeat(64),
}
const source = pluginKey(bundle.source)
const row: PluginInstallation = { active: bundle, previous: null, enabled: true, working: true }
const originalProfile = { uid: 501, path: '/profile/Data', fileId: '1:2', birthTime: '100000' }

const ciphertexts = new Map<string, string>()
const databases: DatabaseSync[] = []
const storage = {
  available: vi.fn(async () => true),
  encrypt: vi.fn(async (plainText: string) => {
    const cipher = randomBytes(32)
    ciphertexts.set(cipher.toString('base64'), plainText)
    return cipher
  }),
  decrypt: vi.fn(async (cipher: Buffer) => {
    const plainText = ciphertexts.get(cipher.toString('base64'))
    if (!plainText) throw new Error('invalid ciphertext')
    return plainText
  }),
}
const verifySigned = vi.fn()
let profile: typeof originalProfile
let trust: ReturnType<typeof createTrust>
const createTrust = (policyPayload = 'host policy') =>
  createRepositoryTrust({ storage, profileIdentity: () => profile, policyPayload, verifySigned })

function database(installation?: PluginInstallation) {
  const db = openDb(':memory:')
  databases.push(db)
  const store = new PluginStore(db, 'unused')
  if (installation) store.save(installation)
  return { db, store }
}

async function approve() {
  const seal = await trust.sealApproval(bundle)
  const approved = { ...row, approval: { kind: 'local', seal } } satisfies PluginInstallation
  return { ...database(approved), approved }
}

beforeEach(() => {
  vi.clearAllMocks()
  profile = { ...originalProfile }
  trust = createTrust()
})

afterEach(() => {
  databases.splice(0).forEach(db => db.close())
  ciphertexts.clear()
})

describe('locally sealed repository approval', () => {
  it('only publishes after a committed save, restores on restart and authorizes verified updates without decrypting on runtime checks', async () => {
    const seal = await trust.sealApproval(bundle)
    expect(seal).toBe(Buffer.from(seal, 'base64').toString('base64'))
    expect(ciphertexts.get(seal)).not.toContain(bundle.digest)
    expect(ciphertexts.get(seal)).not.toContain(bundle.manifest.version)
    const approved = { ...row, approval: { kind: 'local', seal } } satisfies PluginInstallation
    const { db, store } = database()
    await trust.restoreApproval(db, approved)
    store.save(approved)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)

    await trust.restoreApproval(db, approved)
    expect(trust.requireApproval(db, source)).toBe(bundle.digest + ':' + installationRevision(db, source))
    const restarted = createTrust()
    expect(() => restarted.requireApproval(db, source)).toThrow(/^denied$/)
    await restarted.restoreApproval(db, approved)
    expect(restarted.requireApproval(db, source)).toBe(bundle.digest + ':1')

    const update = { ...bundle, digest: 'b'.repeat(64), manifest: { ...bundle.manifest, version: '1.1.0' } }
    store.save({ ...approved, active: update, previous: bundle })
    storage.decrypt.mockClear()
    expect(restarted.requireApproval(db, source)).toBe(update.digest + ':2')
    store.save({ ...approved, previous: update })
    expect(restarted.requireApproval(db, source)).toBe(bundle.digest + ':3')
    expect(storage.decrypt).not.toHaveBeenCalled()
    expect(verifySigned).not.toHaveBeenCalled()
  })

  it.each([
    ['copied database', { path: '/other/Data', fileId: '1:3' }],
    ['moved directory', { path: '/moved/Data' }],
    ['replaced directory', { fileId: '1:3' }],
    ['reused file ID', { birthTime: '200000' }],
    ['another account', { uid: 502 }],
  ])('denies a %s even if it can decrypt the seal', async (_label, changed) => {
    const { db, approved } = await approve()
    await trust.restoreApproval(db, approved)
    const copy = database(approved)
    expect(() => trust.requireApproval(copy.db, source)).toThrow(/^denied$/)
    profile = { ...originalProfile, ...changed }
    await trust.restoreApproval(copy.db, approved)
    expect(() => trust.requireApproval(copy.db, source)).toThrow(/^denied$/)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(verifySigned).not.toHaveBeenCalled()
  })

  it('denies policy and permission changes and reports them in Settings', async () => {
    const { db, store, approved } = await approve()
    const newPolicy = createTrust('updated host policy')
    await newPolicy.restoreApproval(db, approved)
    expect(() => newPolicy.requireApproval(db, source)).toThrow(/^denied$/)
    expect(newPolicy.approvalStatus(db, approved)).toMatchObject({ status: 'required', changes: ['Orbit connector policy changed.'] })

    await trust.restoreApproval(db, approved)
    const expanded = { ...approved, active: { ...bundle, manifest: { ...bundle.manifest,
      connector: { ...connector, origin: 'https://another.example.org' } } } }
    store.save(expanded)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(trust.approvalStatus(db, expanded).status).toBe('required')
    const newGrants = { ...approved, active: { ...bundle, manifest: { ...bundle.manifest, grants: undefined } } }
    store.save(newGrants)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(trust.approvalStatus(db, newGrants)).toMatchObject({ status: 'required', changes: ['Connector permissions changed.'] })
    expect(verifySigned).not.toHaveBeenCalled()
  })

  it('checks enabled state, the stored source and exact seal on each access', async () => {
    const { db, store, approved } = await approve()
    await trust.restoreApproval(db, approved)
    expect(() => trust.requireApproval(db, '789:456:connector')).toThrow(/^denied$/)
    const disabled = { ...approved, enabled: false }
    store.save(disabled)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(trust.approvalStatus(db, disabled).status).toBe('local')
    const tampered = { ...approved, active: { ...bundle, source: { ...bundle.source, ownerId: '999' } } }
    db.prepare('UPDATE plugin_installations SET state=? WHERE plugin_id=?').run(JSON.stringify(tampered), source)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(() => trust.requireApproval(db, '123:999:connector')).toThrow(/^denied$/)

    const replaced = { ...approved, approval: { kind: 'local', seal: randomBytes(32).toString('base64') } } satisfies PluginInstallation
    store.save(replaced)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    await trust.restoreApproval(db, replaced)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(trust.approvalStatus(db, replaced)).toEqual({
      status: 'required', changes: ['Local approval could not be verified.'],
    })
    expect(verifySigned).not.toHaveBeenCalled()
  })

  it.each(['availability', 'decryption'])(
    'keeps a saved seal when Keychain is locked during %s and retries after unlocking', async phase => {
      const { db, store, approved } = await approve()
      if (phase === 'availability') storage.available.mockResolvedValueOnce(false)
      else storage.decrypt.mockRejectedValueOnce(new Error('safeStorage.decryptStringAsync is temporarily unavailable. Please try again.'))
      await trust.restoreApproval(db, approved)
      expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
      expect(trust.approvalStatus(db, approved)).toEqual({
        status: 'required', changes: ['Unlock Keychain and try again.'],
      })
      expect(store.list()).toEqual([approved])
      expect(verifySigned).not.toHaveBeenCalled()
      await trust.restoreApproval(db, approved)
      expect(trust.requireApproval(db, source)).toBe(bundle.digest + ':1')
      expect(storage.encrypt).toHaveBeenCalledTimes(1)
    },
  )

  it('ignores a restore that finishes after revocation', async () => {
    const { db, store, approved } = await approve()
    const { promise, resolve } = deferred<string>()
    const decrypting = deferred()
    storage.decrypt.mockImplementationOnce(() => {
      decrypting.resolve()
      return promise
    })
    const restoring = trust.restoreApproval(db, approved)
    await decrypting.promise
    const revoked = { ...approved, approval: { kind: 'revoked' } } satisfies PluginInstallation
    store.save(revoked)
    trust.forgetApproval(db, approved)
    resolve(ciphertexts.get(approved.approval.seal)!)
    await restoring
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(verifySigned).not.toHaveBeenCalled()
  })

  it('requires explicit signed approval, checks it on each access and never falls back after revocation', () => {
    const { db, store } = database(row)
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(() => trust.requireApproval(db, '789:456:connector')).toThrow(/^denied$/)
    store.save({ ...row, approval: { kind: 'signed' } })
    expect(trust.requireApproval(db, source)).toBe(bundle.digest + ':2')
    verifySigned.mockImplementationOnce(() => { throw new Error('denied') })
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(verifySigned).toHaveBeenCalledTimes(2)
    store.save({ ...row, approval: { kind: 'revoked' } })
    expect(() => trust.requireApproval(db, source)).toThrow(/^denied$/)
    expect(verifySigned).toHaveBeenCalledTimes(2)
  })
})

it('checks real signatures independently for sibling sources and changed policies', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbit-signed-'))
  vi.stubEnv('ORBIT_HOME', home)
  try {
    const directory = join(home, 'connector-trust')
    mkdirSync(directory, { mode: 0o700 })
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(join(directory, 'reviewer.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
    const { db, store } = database()
    function approve(id: string) {
      const active = { ...bundle, source: { ...bundle.source, pluginId: id }, manifest: { ...bundle.manifest, id } }
      const key = pluginKey(active.source)
      const payload = JSON.stringify([profilePayload, key, active.manifest.grants, active.manifest.connector])
      const file = join(directory, createHash('sha256').update(payload).digest('hex') + '.sig')
      writeFileSync(file, sign(null, Buffer.from(payload), privateKey))
      const installation = { ...row, active, approval: { kind: 'signed' as const } }
      store.save(installation)
      return { key, file, installation }
    }
    const first = approve('first')
    const second = approve('second')
    expect(requireApproval(db, first.key)).toBeTruthy()
    expect(requireApproval(db, second.key)).toBeTruthy()
    unlinkSync(first.file)
    expect(() => requireApproval(db, first.key)).toThrow('denied')
    expect(requireApproval(db, second.key)).toBeTruthy()
    const { active } = second.installation
    store.save({ ...second.installation, active: { ...active, manifest: {
      ...active.manifest, connector: { ...connector, origin: 'https://changed.example.org' },
    } } })
    expect(() => requireApproval(db, second.key)).toThrow('denied')
  } finally {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})
