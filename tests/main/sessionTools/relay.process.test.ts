// @vitest-environment node
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLines } from '../../../src/main/lines'
import { sessionToolsSocketPath } from '../../../src/main/paths'
import { sessionToolsServer } from '../../../src/main/sessionTools/launch'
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

const RELAY = resolve(__dirname, '../../../resources/hooks/orbit-session-tools.pl')
const CAP = 'Cap_-0123456789abcdefghijklmnopqrstuvwxyzAB'

/** Starts the relay for run `run`, with ORBIT_SHIFT_CAP set to `cap` (unset when undefined), its output collected. */
function startRelay(socket: string, run: string, cap: string | undefined, stdin: 'pipe' | 'ignore' = 'pipe') {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['ORBIT_SHIFT_CAP']
  if (cap !== undefined) env['ORBIT_SHIFT_CAP'] = cap
  const child = spawn('/usr/bin/perl', [RELAY, socket, run, '30'], { stdio: [stdin, 'pipe', 'inherit'], env })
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

describe('a shift worker\'s relay', () => {
  it('puts ORBIT_SHIFT_CAP in every envelope after the run, and sends none without it', async () => {
    const socket = join(home, 'peer.sock')
    const peer = await capturingPeer(socket)
    try {
      const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'checkpoint', arguments: { note: 'Halfway "there"' } } }
      const withCap = startRelay(socket, 'run-9', CAP)
      withCap.child.stdin!.end(`${JSON.stringify(message)}\n`)
      expect(await withCap.closed).toBe(0)
      expect(withCap.out).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }])
      expect(peer.lines).toEqual([`{"orbit":1,"run":"run-9","cap":"${CAP}","message":${JSON.stringify(message)}}`])
      const without = startRelay(socket, 'run-9', undefined)
      without.child.stdin!.end(`${JSON.stringify(message)}\n`)
      expect(await without.closed).toBe(0)
      expect(peer.lines).toEqual([
        `{"orbit":1,"run":"run-9","cap":"${CAP}","message":${JSON.stringify(message)}}`,
        `{"orbit":1,"run":"run-9","message":${JSON.stringify(message)}}`,
      ])
    } finally {
      peer.close()
    }
  })

  it('reaches the reporting server Orbit answers for that capability', async () => {
    const orbit = new SessionToolsServer({ version: '0.0.0-test', log: (m) => console.warn(m) })
    await orbit.open()
    const heard: unknown[] = []
    orbit.bindShifts({ report: (run, cap, tool, args) => (heard.push([run, cap, tool, args]), Promise.resolve('Recorded.')), isWorker: () => true })
    try {
      const relay = startRelay(sessionToolsSocketPath(), 'run-9', CAP)
      relay.child.stdin!.end(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'submit_result', arguments: { summary: 'Done' } } })}\n`)
      expect(await relay.closed).toBe(0)
      expect(relay.out).toEqual([{ jsonrpc: '2.0', id: 4, result: { content: [{ type: 'text', text: 'Recorded.' }] } }])
      expect(heard).toEqual([['run-9', CAP, 'submit_result', { summary: 'Done' }]])
    } finally {
      orbit.close()
    }
  })

  it('exits 2 without sending anything for a malformed capability', async () => {
    const socket = join(home, 'peer.sock')
    const peer = await capturingPeer(socket)
    try {
      const malformed = ['', 'a'.repeat(31), 'a'.repeat(129), `${'a'.repeat(40)}!`, `${'a'.repeat(20)} ${'a'.repeat(20)}`, `${'a'.repeat(40)}\n`, `${'a'.repeat(32)}","run":"run-other`]
      for (const cap of malformed) {
        const relay = startRelay(socket, 'run-9', cap, 'ignore')
        expect(await relay.closed, JSON.stringify(cap)).toBe(2)
      }
      expect(peer.lines).toEqual([])
    } finally {
      peer.close()
    }
  })

  it('takes the shortest and longest capabilities', async () => {
    const socket = join(home, 'peer.sock')
    const peer = await capturingPeer(socket)
    try {
      for (const cap of ['a'.repeat(32), 'Z'.repeat(128)]) {
        const relay = startRelay(socket, 'run-9', cap)
        relay.child.stdin!.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`)
        expect(await relay.closed).toBe(0)
      }
      expect(peer.lines.map((l) => (JSON.parse(l) as { cap: string }).cap)).toEqual(['a'.repeat(32), 'Z'.repeat(128)])
    } finally {
      peer.close()
    }
  })
})

describe('the orbit relay a launch names (TOOL-296)', () => {
  it('serves Orbit\'s instructions, the same text agy\'s launch appends to its system prompt', async () => {
    // Claude reads the instructions with its system prompt; Codex shows them as the server's tool namespace; agy never
    // shows them, so its adapter appends this same INSTRUCTIONS to the session's system prompt (tests/main/providers/gemini.test.ts).
    expect(await relayInstructions('run-7')).toBe(INSTRUCTIONS)
  })
})
