// @vitest-environment node
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import RELAY from '../../../resources/hooks/orbit-session-tools.pl?raw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { sessionToolsFor, sessionToolsServer } from '../../../src/main/sessionTools/launch'
import { INSTRUCTIONS } from '../../../src/main/sessionTools/mcp'
import { SessionToolsServer } from '../../../src/main/sessionTools/server'
import { readFirstLine } from '../../../src/main/unixSocket'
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
async function relayInstructions(runId: string, provider: 'claude' | 'codex' = 'claude', chrome?: boolean): Promise<string> {
  const orbit = new SessionToolsServer({ version: '0.0.0-test', log: (m) => console.warn(m) })
  await orbit.open()
  try {
    expect(orbit.listening).toBe(true)
    const { command, args } = sessionToolsServer(runId, provider, chrome)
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

/** Starts the relay for run `run` (or as `server`, a launch's, names it), its output collected. */
function startRelay(socket: string, run: string, server = { command: '/usr/bin/perl', args: ['-e', RELAY, socket, run, '30'] }) {
  const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const out: Record<string, unknown>[] = []
  readLines(child.stdout!, (l) => out.push(JSON.parse(l) as Record<string, unknown>))
  const closed = new Promise<number | null>((done) => child.on('close', done))
  return { child, out, closed }
}

/** A stand-in for Orbit's socket that keeps each envelope line it gets and answers it with an empty result. */
async function capturingPeer(socket: string): Promise<{ lines: string[]; close(): void }> {
  const lines: string[] = []
  const peer = createServer((s) =>
    readFirstLine(s, { maxBytes: 1_000_000, ms: 10_000 }, (line) => {
      lines.push(line)
      const { message } = JSON.parse(line) as { message: { id: number } }
      s.end(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`)
    }),
  )
  await new Promise<void>((done) => peer.listen(socket, done))
  return { lines, close: () => peer.close() }
}

describe('the relay envelope', () => {
  it('carries the run and the message, and nothing else, even with an old ORBIT_SHIFT_CAP in the environment', async () => {
    const socket = join(home, 'peer.sock')
    const peer = await capturingPeer(socket)
    const prev = process.env['ORBIT_SHIFT_CAP']
    process.env['ORBIT_SHIFT_CAP'] = 'Cap_-0123456789abcdefghijklmnopqrstuvwxyzAB'
    try {
      const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_side_sessions', arguments: { note: 'Halfway "there"' } } }
      const relay = startRelay(socket, 'run-9')
      relay.child.stdin!.end(`${JSON.stringify(message)}\n`)
      expect(await relay.closed).toBe(0)
      expect(relay.out).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }])
      expect(peer.lines).toEqual([`{"orbit":1,"run":"run-9","message":${JSON.stringify(message)}}`])
    } finally {
      if (prev === undefined) delete process.env['ORBIT_SHIFT_CAP']
      else process.env['ORBIT_SHIFT_CAP'] = prev
      peer.close()
    }
  })
})

describe('the orbit relay a launch names', () => {
  it('only recommends native Chrome for enabled Codex launches with tools', async () => {
    const enabled = await relayInstructions('run-7', 'codex', true)
    expect(enabled).toContain('The browser access host is unavailable')
    expect(enabled).toContain('cua.getApp("Google Chrome")')
    expect(enabled).toContain('Never switch after a denial')
    const disabled = await relayInstructions('run-7', 'codex', false)
    expect(disabled).not.toContain('cua.getApp')
    expect(disabled).not.toContain('The browser access host is unavailable')
    expect(await relayInstructions('run-7', 'codex')).toBe(disabled)
    for (const instructions of [enabled, disabled]) {
      expect(instructions).toContain(INSTRUCTIONS)
      expect(instructions).toContain('Chrome (even headless) and Electron')
      expect(instructions).toContain('request GUI launch permission before the first attempt')
      expect(instructions).toContain('Respect any denial')
    }
    expect(await relayInstructions('run-7', 'claude', true)).toBe(INSTRUCTIONS)
    expect(sessionToolsFor({ runId: 'run-7', sessionTools: true, tools: 'none', chrome: true }, 'codex')).toBeNull()
  })

  it('carries the relay itself for every provider, and names no file in the data root', () => {
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      const { command, args } = sessionToolsServer('run-7', provider)
      expect(command).toBe('/usr/bin/perl')
      expect(args.slice(0, 2)).toEqual(['-e', RELAY])
      expect(args.slice(2).filter((a) => a.startsWith(home))).toEqual([join(home, 'run', 'tools.sock')])
    }
    // Nothing Claude substitutes in a server's args (${VAR} and ${VAR:-default}).
    expect(RELAY).not.toContain('${')
  })

  it('as a launch starts it, relays a tool call to Orbit and prints the answer; with Orbit not running, answers with an error', async () => {
    const socket = join(home, 'run', 'tools.sock')
    mkdirSync(join(home, 'run'), { recursive: true })
    const call = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_side_sessions', arguments: {} } }
    const launch = () => {
      const relay = startRelay(socket, 'run-7', sessionToolsServer('run-7', 'claude'))
      relay.child.stdin!.end(`${JSON.stringify(call)}\n`)
      return relay
    }
    const peer = await capturingPeer(socket)
    try {
      const up = launch()
      expect(await up.closed).toBe(0)
      expect(up.out).toEqual([{ jsonrpc: '2.0', id: 4, result: {} }])
      expect(peer.lines).toEqual([`{"orbit":1,"run":"run-7","message":${JSON.stringify(call)}}`])
    } finally {
      peer.close()
    }
    rmSync(socket, { force: true })
    const down = launch()
    expect(await down.closed).toBe(0)
    expect(down.out).toEqual([{ jsonrpc: '2.0', id: 4, error: { code: -32000, message: expect.stringContaining('Orbit did not answer (it is not reachable; is Orbit running?)') } }])
  })

  it('serves Orbit\'s instructions, the same text agy\'s launch appends to its system prompt', async () => {
    // Claude reads the instructions with its system prompt; Codex shows them as the server's tool namespace; agy never
    // shows them, so its adapter appends this same INSTRUCTIONS to the session's system prompt (tests/main/providers/gemini.test.ts).
    expect(await relayInstructions('run-7')).toBe(INSTRUCTIONS)
  })
})
