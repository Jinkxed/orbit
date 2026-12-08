// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { waitUntil } from '../../processes'
import { FakeAppServer, HOLD, loadFixture, noSkills } from './fakeAppServer'

/** The Codex sign-in as the dot reads it over Orbit's app-server connection (getAuthStatus), and its changes. */
describe('CodexAdapter account', () => {
  function setup(getAuthStatus: () => unknown, callTimeoutMs?: number) {
    const servers: FakeAppServer[] = []
    const adapter = new CodexAdapter({
      injectSkills: noSkills,
      binPath: '/fake/codex',
      env: {},
      ...(callTimeoutMs ? { callTimeoutMs } : {}),
      spawn: () => {
        const s = new FakeAppServer(loadFixture('simple'))
        s.handlers.set('getAuthStatus', getAuthStatus)
        servers.push(s)
        return s
      },
    })
    return { adapter, server: () => servers[0]! }
  }

  it('a getAuthStatus the app-server never answers fails within the call timeout, naming it', async () => {
    const { adapter } = setup(() => HOLD, 100)
    await expect(adapter.call('getAuthStatus', { includeToken: true, refreshToken: false })).rejects.toThrow(/getAuthStatus/)
  })

  it('says each sign-in change the app-server tells of: the account updated, a login completed', async () => {
    const { adapter, server } = setup(() => ({ authMethod: 'chatgpt', authToken: 'x' }))
    const changes: string[] = []
    const off = adapter.onAccountChange(() => changes.push('changed'))
    await adapter.call('getAuthStatus', { includeToken: true, refreshToken: false })
    // The server's own account/updated as the connection opens (its routing found) counts too; what follows is counted.
    changes.length = 0
    server().emitLine({ jsonrpc: '2.0', method: 'account/updated', params: { authMode: 'chatgpt', planType: 'pro', reason: null } })
    server().emitLine({ jsonrpc: '2.0', method: 'account/login/completed', params: { loginId: null, success: true, error: null, onboardingEntrypoint: null } })
    await waitUntil(() => expect(changes).toEqual(['changed', 'changed']))
    // Rate limits are not a sign-in change.
    server().emitLine({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex' } } })
    off()
    server().emitLine({ jsonrpc: '2.0', method: 'account/updated', params: { authMode: null, planType: null, reason: null } })
    await adapter.call('getAuthStatus', { includeToken: true, refreshToken: false })
    expect(changes).toEqual(['changed', 'changed'])
  })
})
