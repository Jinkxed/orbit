// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubPlugins } from '../../../src/main/plugins/github'
import { PluginInstaller } from '../../../src/main/plugins/install'
import { openDb } from '../../../src/main/store/db'
import { PluginStore } from '../../../src/main/store/plugins'
import { releaseFixture, sampleFiles, TAG_URL, zipFiles } from './releaseFixture'

let root: string
let fixture: ReturnType<typeof releaseFixture>
let db: ReturnType<typeof openDb> | undefined
let store: PluginStore
let installer: PluginInstaller
const ID = 'session-shortcut'
const current = () => true
const owner = {}
const url = (version: string) => TAG_URL + 'v' + version
const changed = vi.fn()
const directory = () => join(root, 'plugins')

function restart() {
  db?.close()
  db = openDb(join(root, 'orbit.db'))
  store = new PluginStore(db, directory())
  installer = new PluginInstaller(store, new GitHubPlugins(fixture.request), changed)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-install-'))
  fixture = releaseFixture()
  fixture.put('1.0.0')
  fixture.put('1.1.0')
  fixture.put('1.2.0')
  changed.mockReset()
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
    expect((await installer.confirm(owner, preview.token, current))[0]?.manifest.version).toBe('1.0.0')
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
    await confirm((await inspect('1.1.0')).token)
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
