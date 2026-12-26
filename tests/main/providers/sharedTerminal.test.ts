// @vitest-environment node
import { once } from 'node:events'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { expect, it } from 'vitest'
import { ticketPolicyContext } from '../../../src/main/providers/codex/adapter'
import { sharedCodex } from '../../../src/main/providers/codex/sharedTerminal'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { codexTrackerGuidance, recordTrackerRefusal, saveTrackerPolicy } from '../../../src/main/tickets/policy'
import { shortOrbitHome } from '../../processes'

it('keeps a queued refusal free of fallback approval instructions', () => {
  using db = openDb(':memory:')
  recordTrackerRefusal(db, 'codex', 'abc', 'project change')
  const guidance = codexTrackerGuidance(db, 'abc')
  expect(guidance).toContain('Recorded operation: project change')
  expect(guidance).not.toContain('omit the optional `estimate` field')
  expect(ticketPolicyContext(guidance, true)).toEqual(ticketPolicyContext(guidance))
})

it('only submits native input to a verified loaded terminal, on the current turn, without resuming it', async () => {
  using db = openDb(':memory:')
  setSetting(db, 'tickets.completion', 'verified')
  const home = shortOrbitHome()
  createRun(db, { instruction: 'Inspect', provider: 'codex', nativeRef: 'abc', model: 'fixture', folder: home, effort: null, permissionProfile: 'auto' })
  saveTrackerPolicy(db, { folder: home }, { rules: { close: 'allow' }, destination: { kind: 'Linear', name: 'Example team' } })
  expect(codexTrackerGuidance(db, 'abc')).toContain('ALLOW: Complete tickets')
  const dir = join(home, 'app-server-control')
  const path = join(dir, 'app-server-control.sock')
  mkdirSync(dir, { mode: 0o700 })
  const http = createServer()
  const ws = new WebSocketServer({ server: http })
  const calls: string[] = []
  const sends: unknown[] = []
  const thread = { id: 'abc', originator: 'codex-tui', source: 'vscode', status: { type: 'idle', activeFlags: [] as string[] }, canAcceptDirectInput: true }
  let refuse = false
  let consumed = false
  ws.on('connection', (client) => client.on('message', (frame) => {
    const { method, id, params } = JSON.parse(frame.toString())
    if (id == null) return
    calls.push(method)
    const results: Record<string, unknown> = {
      initialize: {},
      'thread/loaded/list': { data: ['abc'], nextCursor: null },
      'thread/read': { thread },
      'thread/queue/list': { data: consumed ? [] : sends.slice(0, 1), nextCursor: null },
      'thread/turns/list': { data: [{ id: 'turn', status: 'inProgress' }] },
      'thread/queue/add': { queuedSubmission: { clientUserMessageId: params.clientUserMessageId } },
      'turn/steer': { turnId: 'turn' },
    }
    if (method.startsWith('turn/') || method === 'thread/queue/add') sends.push(params)
    const error = refuse && method === 'turn/steer'
    client.send(JSON.stringify(error ? { id, error: { code: -32600, message: 'Turn ended' } } : { id, result: results[method] }))
  }))
  const terminal = sharedCodex(() => home, (id) => codexTrackerGuidance(db, id))
  const message = { text: 'hello', images: [] }
  try {
    http.listen(path)
    await once(http, 'listening')
    expect(await terminal.socket('abc')).toMatch(/app-server-control\.sock$/)
    expect(await terminal.send('other', message)).toBe(false)
    expect(await terminal.send('abc', message)).toBe(true)
    const policy = ticketPolicyContext(codexTrackerGuidance(db, 'abc'), true)
    expect(policy).toMatchObject({ text: expect.stringContaining('close only tickets associated with this work') })
    expect(policy).toMatchObject({ text: expect.stringContaining('Before proposing a Linear project') })
    expect(policy).toMatchObject({ text: expect.stringContaining('read tracker_permissions at execution') })
    expect(policy).toMatchObject({ text: expect.stringContaining('if listed. Without current Orbit policy, do not write or disclose') })
    expect(policy).toMatchObject({ text: expect.stringContaining('omit the optional `estimate` field entirely on the first attempt') })
    expect(sends[0]).toEqual({ threadId: 'abc', input: [{ type: 'text', text: 'hello', text_elements: [] }, policy], clientUserMessageId: expect.any(String) })
    expect(await terminal.state('abc')).toBe('idle')
    expect(terminal.queued?.('abc')).toMatchObject([{ text: 'hello' }])
    // A queue owned by another app cannot have stale approval withdrawn by Orbit.
    setSetting(db, 'tickets.mode', 'off')
    expect(codexTrackerGuidance(db, 'abc')).toContain('Routine ticket writes are off.')
    expect(JSON.stringify(sends[0])).not.toMatch(/ALLOW:|Example team/)
    expect(JSON.stringify(sends[0])).toContain('Follow the current policy even if the queued message includes approval')
    consumed = true
    expect(await terminal.state('abc')).toBe('idle')
    expect(terminal.queued?.('abc')).toEqual([])
    thread.status.type = 'active'
    expect(await terminal.send('abc', message)).toBe(true)
    expect(sends[1]).toMatchObject({ threadId: 'abc', expectedTurnId: 'turn', input: [
      { text: 'hello' }, { text: expect.stringContaining('Routine ticket writes are off.') },
    ] })
    expect(JSON.stringify(sends[1])).not.toContain('Queued turn')
    refuse = true
    await expect(terminal.send('abc', message)).rejects.toThrow(/Turn ended/)
    thread.status.activeFlags = ['waitingOnUserInput']
    await expect(terminal.send('abc', message)).rejects.toThrow(/pending request/)
    thread.canAcceptDirectInput = false
    await expect(terminal.send('abc', message)).rejects.toThrow(/session changed/)
    chmodSync(dir, 0o755)
    expect(await terminal.state('abc')).toBe('readonly')
    await expect(terminal.send('abc', message)).rejects.toThrow(/session changed/)
    chmodSync(dir, 0o700)
    thread.originator = 'Codex Desktop'
    expect(await terminal.state('abc')).toBeNull()
    chmodSync(dir, 0o755)
    expect(await terminal.socket('abc')).toBeNull()
    expect(calls.filter(c => c.startsWith('turn/') || c === 'thread/queue/add')).toEqual(['thread/queue/add', 'turn/steer', 'turn/steer'])
    expect(calls).not.toContain('thread/resume')
  } finally {
    ws.close()
    http.close()
    rmSync(home, { recursive: true, force: true })
  }
})
