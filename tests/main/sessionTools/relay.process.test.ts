// @vitest-environment node
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { INSTRUCTIONS } from '../../../src/main/sessionTools/mcp'
import { SessionToolsServer } from '../../../src/main/sessionTools/server'
import { shortOrbitHome, waitUntil } from '../../processes'

// The relay a launch names, started for real against Orbit's own socket end: what each CLI's model is told. Each
// provider's launch names exactly sessionToolsServer(runId) (claude.args, codex and gemini tests), so its relay stands
// for all three here.

let prior: string | undefined
let home: string

// The session tools socket lives under ORBIT_HOME, which must stay short: macOS limits a socket path to 104 bytes.
beforeEach(() => {
  prior = process.env['ORBIT_HOME']
  home = shortOrbitHome()
  process.env['ORBIT_HOME'] = home
})
afterEach(() => {
  if (prior === undefined) delete process.env['ORBIT_HOME']
  else process.env['ORBIT_HOME'] = prior
  rmSync(home, { recursive: true, force: true })
})

/**
 * The instructions the relay `sessionToolsServer(runId)` names tells the model, asked initialize as a CLI asks it. Waits
 * on the relay, which ends once its stdin closes.
 */
async function relayInstructions(runId: string): Promise<string> {
  const orbit = new SessionToolsServer({ version: '0.0.0-test', log: (m) => console.warn(m) })
  await orbit.open()
  try {
    expect(orbit.listening).toBe(true)
    const { command, args } = sessionToolsServer(runId, 'claude')
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] })
    const out = new Map<unknown, Record<string, unknown>>()
    readLines(child.stdout, (l) => {
      const message = JSON.parse(l) as Record<string, unknown>
      out.set(message['id'], message['result'] as Record<string, unknown>)
    })
    const closed = new Promise<number | null>((done) => child.on('close', done))
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
    child.stdin.end()
    await waitUntil(() => expect([...out.keys()]).toEqual([1]), closed)
    expect(await closed).toBe(0)
    return String(out.get(1)?.['instructions'])
  } finally {
    orbit.close()
  }
}

describe('the orbit relay a launch names (TOOL-296)', () => {
  it('serves Orbit\'s instructions, the same text agy\'s launch appends to its system prompt', async () => {
    // Claude reads the instructions with its system prompt; Codex shows them as the server's tool namespace; agy never
    // shows them, so its adapter appends this same INSTRUCTIONS to the session's system prompt (tests/main/providers/gemini.test.ts).
    expect(await relayInstructions('run-7')).toBe(INSTRUCTIONS)
  })
})
