import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { CodexAdapter } from '../../src/main/providers/codex/adapter'
import { CodexRemoteControl } from '../../src/main/providers/codex/remoteControl'
import { codexServerLogPath, isRemoteControlLine, readCodexServerRecord, stopCodexServer } from '../../src/main/providers/codex/server'
import type { RemoteControlStatus } from '../../src/shared/remoteControl'
import { skillInjector } from '../../src/main/skills/catalog'
import { openDb } from '../../src/main/store/db'

// Turns remote control on for a real bundled codex app-server that Orbit starts on its own socket in the temp ORBIT_HOME
// tests/live/setup.ts gives this file (never Chad's Orbit server), against the real ChatGPT backend, then off again; the
// server is stopped at the end. Ephemeral, so Chad's Codex config is never changed. While the ChatGPT app holds this
// Mac's one phone connection (Control this Mac on), ChatGPT answers 409 and the status is in-use; otherwise this server
// takes the connection for the test's length.
describe.skipIf(process.env['ORBIT_LIVE'] !== '1')('codex remote control (live)', () => {
  const adapter = new CodexAdapter({ injectSkills: skillInjector(openDb(':memory:'), 'codex') })
  const seen: RemoteControlStatus[] = []
  let settle: (s: RemoteControlStatus) => void = () => {}
  const rc = new CodexRemoteControl({
    host: adapter,
    onChange: () => {
      const s = rc.status()
      seen.push(s)
      settle(s)
    },
  })

  afterAll(async () => {
    rc.dispose()
    await adapter.dispose()
    const server = readCodexServerRecord()
    await stopCodexServer()
    if (server) console.log(`stopped the codex app-server this test started (pid ${server.pid})`)
  })

  /** The next status that is not connecting. */
  const settled = () =>
    new Promise<RemoteControlStatus>((resolve) => {
      settle = (s) => s.state !== 'connecting' && resolve(s)
    })

  it('connects, or says another app holds the connection, then turns off', async () => {
    const outcome = settled()
    await rc.set(true)
    const status = await outcome
    console.log(`statuses: ${seen.map((s) => s.state).join(' -> ')}; settled: ${JSON.stringify(status)}`)
    expect(['in-use', 'connected']).toContain(status.state)
    if (status.state === 'in-use') {
      // The server logged ChatGPT's refusal, which is how Orbit told it apart from other failures.
      const lines = readFileSync(codexServerLogPath(), 'utf8').split('\n').filter(isRemoteControlLine)
      expect(lines.at(-1)).toMatch(/409 Conflict.*Remote app server already online/)
    }

    const devices = await rc.devices()
    console.log(`paired devices: ${JSON.stringify(devices)}`)
    expect(devices?.paired).toBeGreaterThanOrEqual(0)

    await rc.set(false)
    expect(rc.status()).toEqual({ state: 'off' })
    expect((await adapter.call<{ status: string }>('remoteControl/status/read', {})).status).toBe('disabled')
  })
})
