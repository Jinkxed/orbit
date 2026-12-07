// @vitest-environment node
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { COST_RULE, COST_TOOL } from '../../../src/main/sessionTools/mcp'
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
 * What the relay `sessionToolsServer(runId)` names tells the model, asked initialize and tools/list as a CLI asks them:
 * its instructions, and each tool's description by name. Waits on the relay, which ends once its stdin closes.
 */
async function relaySays(runId: string): Promise<{ instructions: string; tools: Record<string, string> }> {
  const orbit = new SessionToolsServer({ version: '0.0.0-test', log: (m) => console.warn(m) })
  await orbit.open()
  try {
    expect(orbit.listening).toBe(true)
    const { command, args } = sessionToolsServer(runId)
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] })
    const out = new Map<unknown, Record<string, unknown>>()
    readLines(child.stdout, (l) => {
      const message = JSON.parse(l) as Record<string, unknown>
      out.set(message['id'], message['result'] as Record<string, unknown>)
    })
    const closed = new Promise<number | null>((done) => child.on('close', done))
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    child.stdin.end()
    await waitUntil(() => expect([...out.keys()].sort()).toEqual([1, 2]), closed)
    expect(await closed).toBe(0)
    const tools = (out.get(2)?.['tools'] ?? []) as { name: string; description: string }[]
    return { instructions: String(out.get(1)?.['instructions']), tools: Object.fromEntries(tools.map((t) => [t.name, t.description])) }
  } finally {
    orbit.close()
  }
}

describe('the orbit relay a launch names (TOOL-296)', () => {
  it('tells the model when a session writes its cost to a ticket, where each CLI shows it', async () => {
    const says = await relaySays('run-7')
    // Claude reads the instructions with its system prompt; Codex shows them as the server's tool namespace.
    expect(says.instructions).toContain(COST_RULE)
    // agy shows its model each tool's description and never the server's instructions (probed 2026-12-07), so the rule
    // rides on session_cost's too.
    expect(says.tools[COST_TOOL]).toContain(COST_RULE)
  })
})
