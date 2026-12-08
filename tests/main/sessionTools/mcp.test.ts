// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { answerMcp, COST_TOOL, INSTRUCTIONS, LIST_TOOL, NOTIFY_TOOL, START_TOOL, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'

const handlers = (over: Partial<SessionToolHandlers> = {}): SessionToolHandlers => ({
  start: vi.fn(async (runId: string, args: Record<string, unknown>) => `started for ${runId}: ${String(args['prompt'])}`),
  list: vi.fn(async (runId: string) => `list for ${runId}`),
  cost: vi.fn(async (runId: string) => `cost for ${runId}`),
  notify: vi.fn(async (runId: string, args: Record<string, unknown>) => `notified for ${runId}: ${String(args['title'])}`),
  ...over,
})

const ask = (message: unknown, tools = handlers()) => answerMcp('run-1', message, tools, '1.2.3')

describe('the orbit MCP server', () => {
  it('initialize echoes a protocol version it knows, else answers its latest, with tools, its name and instructions', async () => {
    const known = (await ask({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } })) as { result: Record<string, unknown> }
    expect(known).toMatchObject({ jsonrpc: '2.0', id: 0 })
    expect(known.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'orbit', version: '1.2.3' } })
    expect(known.result['instructions']).toMatch(/start_side_session/)
    // Files the user should look at come as Markdown links to their absolute paths, which Orbit shows as images.
    expect(known.result['instructions']).toMatch(/Markdown link to its absolute path: Orbit shows linked images in the thread\. /)
    // A session writes its cost to a ticket itself, only one it created and is closing (TOOL-296): every provider's model
    // reads it here (agy's through its session's system prompt, providers/gemini/adapter.ts).
    expect(known.result['instructions']).toMatch(
      /When you move an issue tracker ticket \(such as a Linear issue\) that you created in this session to a completed state, first call session_cost, then add a comment to that ticket with the cost it returns\. Do not add cost to tickets you did not create in this session, and do not close tickets just to add it\. /,
    )
    // agy keeps a session's first append, so a session resumed without the tools still reads this: it skips their steps.
    expect(known.result['instructions']).toMatch(
      /Skip any step here that calls start_side_session, list_side_sessions, session_cost or notify when that tool is not in your tool list\.$/,
    )
    const unknown = (await ask({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } })) as { result: Record<string, unknown> }
    expect(unknown.result['protocolVersion']).toBe('2025-06-18')
  })

  it('lists the four tools, start taking a required prompt and an optional provider, model and folder', async () => {
    const res = (await ask({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as {
      result: { tools: { name: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }[] }
    }
    expect(res.result.tools.map((t) => t.name)).toEqual([START_TOOL, LIST_TOOL, COST_TOOL, NOTIFY_TOOL])
    const [start, list, cost, notify] = res.result.tools
    expect(notify!.inputSchema['required']).toEqual(['title'])
    expect(Object.keys(notify!.inputSchema['properties'] as object)).toEqual(['title', 'body'])
    expect(notify!.annotations['readOnlyHint']).toBe(false)
    expect(INSTRUCTIONS).toContain(`Call ${NOTIFY_TOOL} when the user asks to be notified`)
    // session_cost takes nothing and changes nothing; the ticket rule is said once, in the instructions, never repeated
    // in its description.
    expect(cost!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false })
    expect(cost!.annotations['readOnlyHint']).toBe(true)
    expect(cost!.description).toBe(
      'What this session cost so far at API list prices, the side sessions it started included, read up to now (this turn too), as text to paste.',
    )
    expect(start!.inputSchema['required']).toEqual(['prompt'])
    expect(Object.keys(start!.inputSchema['properties'] as object)).toEqual(['prompt', 'provider', 'model', 'folder'])
    expect((start!.inputSchema['properties'] as Record<string, { enum?: string[] }>)['provider']!.enum).toEqual(['claude', 'codex', 'gemini'])
    expect(list!.annotations['readOnlyHint']).toBe(true)
    expect(start!.annotations['readOnlyHint']).toBe(false)
  })

  it('a tools/call goes to its tool for the calling run and answers its text', async () => {
    const tools = handlers()
    expect(await ask({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: START_TOOL, arguments: { prompt: 'Fix the build' } } }, tools)).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: 'started for run-1: Fix the build' }] },
    })
    expect(tools.start).toHaveBeenCalledWith('run-1', { prompt: 'Fix the build' })
    expect(await ask({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: LIST_TOOL } }, tools)).toMatchObject({
      result: { content: [{ type: 'text', text: 'list for run-1' }] },
    })
    expect(await ask({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: COST_TOOL, arguments: {} } }, tools)).toEqual({
      jsonrpc: '2.0',
      id: 9,
      result: { content: [{ type: 'text', text: 'cost for run-1' }] },
    })
    expect(tools.cost).toHaveBeenCalledWith('run-1')
    expect(await ask({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: NOTIFY_TOOL, arguments: { title: 'Build done' } } }, tools)).toMatchObject({
      result: { content: [{ type: 'text', text: 'notified for run-1: Build done' }] },
    })
  })

  it('a tool that fails answers its reason as an error result the model reads', async () => {
    const tools = handlers({ start: async () => Promise.reject(new Error('This card already has 8 side sessions running')) })
    expect(await ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: START_TOOL, arguments: { prompt: 'x' } } }, tools)).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { content: [{ type: 'text', text: 'This card already has 8 side sessions running' }], isError: true },
    })
  })

  it('answers ping; an unknown tool, an unknown method and a malformed request get JSON-RPC errors', async () => {
    expect(await ask({ jsonrpc: '2.0', id: 5, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 5, result: {} })
    expect(await ask({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'rm_rf' } })).toMatchObject({ id: 6, error: { code: -32602 } })
    expect(await ask({ jsonrpc: '2.0', id: 7, method: 'resources/list' })).toMatchObject({ id: 7, error: { code: -32601 } })
    expect(await ask({ jsonrpc: '2.0', id: 8 })).toMatchObject({ id: 8, error: { code: -32600 } })
  })

  it('answers a batch with an array of its requests\' answers, nothing for one of notifications only, an error for an empty one', async () => {
    const tools = handlers()
    expect(
      await ask([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: LIST_TOOL } }], tools),
    ).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'list for run-1' }] } },
    ])
    expect(await ask([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).toBeNull()
    expect(await ask([])).toMatchObject({ id: null, error: { code: -32600 } })
  })

  it('answers nothing to a notification, or to a message with no id it could answer', async () => {
    const tools = handlers()
    expect(await ask({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools)).toBeNull()
    expect(await ask({ jsonrpc: '2.0', method: 'tools/call', params: { name: START_TOOL, arguments: { prompt: 'x' } } }, tools)).toBeNull()
    expect(await ask('not an object')).toBeNull()
    expect(tools.start).not.toHaveBeenCalled()
  })
})
