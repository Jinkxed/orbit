// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { issuesFromResult, resultTexts, TICKET_STATUS_MAX, TICKET_TITLE_MAX, ToolCallLineReader } from '../../../src/main/tickets/parse'
import { TICKET_DESCRIPTION_MAX } from '../../../src/shared/tickets'

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const UUID_SERVER = 'mcp__17421fa5-451f-41a1-b0ce-efcf4b8267ce'

const issue = (over: Record<string, unknown> = {}) => ({
  id: 'INT-2548',
  uuid: '63ed0000-0000-0000-0000-000000000000',
  title: 'Vale 3P 1/9: move migrations',
  description: 'Atlas community edition cannot migrate views.',
  url: 'https://linear.app/sectionai/issue/INT-2548/vale-3p-19-move',
  createdAt: '2026-11-12T16:28:48.598Z',
  updatedAt: '2026-11-12T16:28:48.598Z',
  status: 'Backlog',
  statusType: 'backlog',
  team: 'Intelligence',
  ...over,
})

const claudeCall = (id: string, name: string, input: Record<string, unknown>, at = iso(0)) =>
  JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id, name, input }] } })

const claudeResult = (id: string, content: unknown, at = iso(0)) =>
  JSON.stringify({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })

const textBlocks = (value: unknown) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]

const codexCall = (callId: string, name: string, args: Record<string, unknown>, namespace?: string, at = iso(0)) =>
  JSON.stringify({
    timestamp: at,
    type: 'response_item',
    payload: { type: 'function_call', name, ...(namespace ? { namespace } : {}), arguments: JSON.stringify(args), call_id: callId },
  })

const codexOutput = (callId: string, output: unknown, at = iso(0)) =>
  JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output } })

/** Feeds lines at consecutive byte offsets, as the scanner does. */
function feedAll(reader: ToolCallLineReader, lines: string[], from = 0): number {
  let at = from
  for (const line of lines) {
    reader.feed(line, at)
    at += Buffer.byteLength(line) + 1
  }
  return at
}

/** What the reader found, as the tickets alone. */
const ticketsOf = (reader: ToolCallLineReader) => {
  const { created, seen } = reader.finds()
  return { created: created.map((f) => f.ticket), seen: seen.map((f) => f.ticket) }
}

const claudeReader = () => new ToolCallLineReader('claude', () => NOW)
const codexReader = () => new ToolCallLineReader('codex', () => NOW)

describe('ToolCallLineReader', () => {
  it('claude save_issue without id is created', () => {
    const reader = claudeReader()
    const end = feedAll(reader, [
      claudeCall('toolu_x', 'mcp__linear__save_issue', { team: 'Intelligence', title: 'Vale 3P 1/9: move migrations' }),
      claudeResult('toolu_x', textBlocks(issue())),
    ])
    expect(ticketsOf(reader)).toEqual({
      created: [
        {
          id: 'INT-2548',
          title: 'Vale 3P 1/9: move migrations',
          description: 'Atlas community edition cannot migrate views.',
          url: 'https://linear.app/sectionai/issue/INT-2548/vale-3p-19-move',
          status: 'Backlog',
          statusType: 'backlog',
          updatedAt: '2026-11-12T16:28:48.598Z',
        },
      ],
      seen: [],
    })
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('server name may be a UUID', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_x', `${UUID_SERVER}__save_issue`, { team: 'Intelligence', title: 'x' }),
      claudeResult('toolu_x', textBlocks(issue())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2548'])
  })

  it('a plain string tool_result is read too', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_x', 'mcp__linear__create_issue', { title: 'x' }),
      claudeResult('toolu_x', JSON.stringify(issue())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2548'])
  })

  it('save_issue with id only updates', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_y', `${UUID_SERVER}__save_issue`, { id: 'INT-2548', state: 'In Progress' }),
      claudeResult('toolu_y', textBlocks(issue({ status: 'In Progress', statusType: 'started' }))),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.status, t.statusType])).toEqual([['INT-2548', 'In Progress', 'started']])
  })

  it('get_issue and update_issue results are seen, not created', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_a', 'mcp__linear__get_issue', { id: 'INT-2548' }),
      claudeResult('toolu_a', textBlocks(issue())),
      claudeCall('toolu_b', 'mcp__linear__update_issue', { id: 'INT-2548', stateId: 's' }),
      claudeResult('toolu_b', textBlocks(issue({ status: 'Done', statusType: 'completed' }))),
    ])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => t.statusType)).toEqual(['backlog', 'completed'])
  })

  it('list_issues result updates every issue', () => {
    const reader = claudeReader()
    const b = issue({ id: 'INT-2549', url: 'https://linear.app/sectionai/issue/INT-2549/views', status: 'Done', statusType: 'completed' })
    feedAll(reader, [
      claudeCall('toolu_l', 'mcp__linear__list_issues', { team: 'Intelligence' }),
      claudeResult('toolu_l', textBlocks({ issues: [issue(), b], hasNextPage: false })),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.statusType])).toEqual([
      ['INT-2548', 'backlog'],
      ['INT-2549', 'completed'],
    ])
  })

  it('a result paired with a call that is not a Linear tool of interest is ignored', () => {
    const reader = claudeReader()
    feedAll(reader, [claudeCall('toolu_r', 'Read', { file_path: '/x' }), claudeResult('toolu_r', textBlocks(issue()))])
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
  })

  it('codex function_call pairs with its output by call_id', () => {
    const reader = codexReader()
    const end = feedAll(reader, [
      codexCall('call_abc', 'create_issue', { title: 'Vale 3P 1/9: move migrations' }, 'mcp__linear'),
      codexOutput('call_abc', [{ type: 'input_text', text: JSON.stringify(issue()) }]),
    ])
    expect(ticketsOf(reader).created.map((t) => [t.id, t.statusType])).toEqual([['INT-2548', 'backlog']])
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('codex names that embed the server, and string outputs, work too', () => {
    const reader = codexReader()
    feedAll(reader, [
      codexCall('call_1', 'mcp__linear__save_issue', { title: 'x' }),
      codexOutput('call_1', JSON.stringify(issue())),
      codexCall('call_2', 'mcp__linear__save_issue', { id: 'INT-2548', state: 'Done' }),
      codexOutput('call_2', JSON.stringify(issue({ status: 'Done', statusType: 'completed' }))),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => t.id)).toEqual(['INT-2548'])
    expect(seen.map((t) => t.statusType)).toEqual(['completed'])
  })

  it('error and non-JSON results resolve the call', () => {
    const reader = claudeReader()
    const end = feedAll(reader, [
      claudeCall('toolu_e', 'mcp__linear__save_issue', { title: 'x' }),
      claudeResult('toolu_e', textBlocks({ error: 'invalid_request', message: 'Could not find referenced Issue.', status: 400 })),
      claudeCall('toolu_f', 'mcp__linear__save_issue', { title: 'y' }),
      claudeResult('toolu_f', 'Could not find referenced Issue.'),
    ])
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('a result without a linear.app issue URL is ignored', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_u', 'mcp__linear__save_issue', { title: 'x' }),
      claudeResult('toolu_u', textBlocks(issue({ url: 'https://example.com/issue/INT-2548' }))),
      claudeCall('toolu_v', 'mcp__linear__save_issue', { title: 'y' }),
      claudeResult('toolu_v', textBlocks(issue({ url: 'https://linear.app/sectionai/issue/INT-25484/other' }))),
      claudeCall('toolu_w', 'mcp__linear__save_issue', { title: 'z' }),
      claudeResult('toolu_w', textBlocks(issue({ url: undefined }))),
    ])
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
  })

  it('an unanswered call holds the offset', () => {
    const fresh = claudeReader()
    fresh.feed(claudeCall('toolu_p', 'mcp__linear__save_issue', { title: 'x' }, iso(0)), 100)
    expect(fresh.resumeAt(500)).toBe(100)

    const stale = claudeReader()
    stale.feed(claudeCall('toolu_p', 'mcp__linear__save_issue', { title: 'x' }, iso(20 * 60_000)), 100)
    expect(stale.resumeAt(500)).toBe(500)
  })

  it('the hold is the earliest call still waiting, and a call with no timestamp never holds', () => {
    const reader = claudeReader()
    reader.feed(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_n', name: 'mcp__linear__get_issue', input: {} }] } }), 50)
    reader.feed(claudeCall('toolu_1', 'mcp__linear__save_issue', { title: 'a' }), 100)
    reader.feed(claudeCall('toolu_2', 'mcp__linear__save_issue', { title: 'b' }), 200)
    expect(reader.resumeAt(900)).toBe(100)
    reader.feed(claudeResult('toolu_1', textBlocks(issue())), 300)
    expect(reader.resumeAt(900)).toBe(200)
  })

  it('pairs several calls and results on one line', () => {
    const reader = claudeReader()
    const b = issue({ id: 'INT-2549', url: 'https://linear.app/sectionai/issue/INT-2549/views' })
    feedAll(reader, [
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(0),
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_1', name: 'mcp__linear__save_issue', input: { title: 'a' } },
            { type: 'tool_use', id: 'toolu_2', name: 'mcp__linear__save_issue', input: { title: 'b' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: iso(0),
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: textBlocks(issue()) },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: textBlocks(b) },
          ],
        },
      }),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2548', 'INT-2549'])
  })

  it('malformed JSON lines never throw', () => {
    const reader = claudeReader()
    reader.feed(claudeCall('toolu_m', 'mcp__linear__save_issue', { title: 'x' }), 0)
    const bad = [
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__linear__save_issue"',
      'not json save_issue',
      'toolu_m garbage',
      JSON.stringify({ type: 'assistant', message: { content: 'save_issue' } }),
      JSON.stringify({ type: 'assistant', message: { content: [null, 5, { type: 'tool_use', name: 7 }] }, note: 'save_issue' }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_m', content: [null, { type: 'text' }] }] } }),
      JSON.stringify(['save_issue']),
      'null',
    ]
    for (const line of bad) expect(() => reader.feed(line, 10)).not.toThrow()
    const codex = codexReader()
    for (const line of [...bad, JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'save_issue', arguments: '{oops', call_id: 'c' } })]) {
      expect(() => codex.feed(line, 10)).not.toThrow()
    }
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
  })
})

/** A Codex exec call, as real rollouts record a script calling Codex's apps connector. */
const execCall = (callId: string, script: string, at = iso(0)) =>
  JSON.stringify({
    timestamp: at,
    ordinal: 243,
    type: 'response_item',
    payload: { type: 'custom_tool_call', id: 'ctc_09cd', status: 'completed', call_id: callId, name: 'exec', input: script },
  })

/** An exec output: a "Script completed" block, then one block per `text(...)` the script printed. */
const execOutput = (callId: string, printed: unknown[], at = iso(0)) =>
  JSON.stringify({
    timestamp: at,
    ordinal: 247,
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      id: 'ctco_01a1',
      call_id: callId,
      output: [
        { type: 'input_text', text: 'Script completed\nWall time 6.4 seconds\nOutput:\n' },
        ...printed.map((p) => ({ type: 'input_text', text: typeof p === 'string' ? p : JSON.stringify(p) })),
      ],
    },
  })

/** An MCP tool's return as an exec script prints it: the issue JSON inside text content blocks. */
const mcpResult = (...values: unknown[]) => ({
  content: values.map((v) => ({ type: 'text', text: JSON.stringify(v) })),
  structuredContent: null,
  isError: false,
})

/** An issue Linear created moments before the output line, as save_issue returns it. */
const fresh = (over: Record<string, unknown> = {}) =>
  issue({
    id: 'INT-2426',
    title: 'Roadmap: preserve division names when inheriting parent company context',
    url: 'https://linear.app/sectionai/issue/INT-2426/roadmap-preserve-division-names',
    createdAt: iso(1_000),
    updatedAt: iso(1_000),
    status: 'In Progress',
    statusType: 'started',
    ...over,
  })

const SAVE_SCRIPT =
  'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"Roadmap: preserve division names",state:"In Progress",priority:2}));\n' +
  'text(await tools.exec_command({cmd:"cat packages/design-system/src/Field/Field.tsx | head -150"}));'

describe('ToolCallLineReader: Codex exec scripts', () => {
  it('a save_issue script with a fresh issue in an MCP-wrapped output is created', () => {
    const reader = codexReader()
    const end = feedAll(reader, [execCall('call_RGbc', SAVE_SCRIPT), execOutput('call_RGbc', [mcpResult(fresh())])])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => [t.id, t.url, t.status, t.statusType])).toEqual([
      ['INT-2426', 'https://linear.app/sectionai/issue/INT-2426/roadmap-preserve-division-names', 'In Progress', 'started'],
    ])
    expect(seen).toEqual([])
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('an unanswered exec call holds the offset like any Linear call', () => {
    const reader = codexReader()
    reader.feed(execCall('call_RGbc', SAVE_SCRIPT), 100)
    expect(reader.resumeAt(500)).toBe(100)
    reader.feed(execOutput('call_RGbc', [mcpResult(fresh())]), 300)
    expect(reader.resumeAt(500)).toBe(500)
  })

  it('a save_issue script that names the issue id is an update: seen', () => {
    const reader = codexReader()
    const script = 'text(await tools.mcp__codex_apps__linear_save_issue({id:"INT-2426",state:"Done"}));'
    feedAll(reader, [execCall('call_u', script), execOutput('call_u', [mcpResult(fresh({ status: 'Done', statusType: 'completed' }))])])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.statusType])).toEqual([['INT-2426', 'completed']])
  })

  it('a script naming a longer id that shares the prefix does not name the issue', () => {
    const reader = codexReader()
    const script = 'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"Follow-up to INT-24260"}));'
    feedAll(reader, [execCall('call_p', script), execOutput('call_p', [mcpResult(fresh())])])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2426'])
  })

  it('an issue Linear created long before the output is seen, even from a save_issue script', () => {
    const reader = codexReader()
    feedAll(reader, [
      execCall('call_o', SAVE_SCRIPT),
      execOutput('call_o', [mcpResult(fresh({ createdAt: iso(16 * 60_000) }), fresh({ id: 'INT-2427', url: 'https://linear.app/sectionai/issue/INT-2427/x', createdAt: iso(-2 * 60_000) }))]),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => t.id)).toEqual(['INT-2426', 'INT-2427'])
  })

  it('an issue created inside the window (up to a minute after the output, for skew) is created', () => {
    const reader = codexReader()
    feedAll(reader, [
      execCall('call_w', SAVE_SCRIPT),
      execOutput('call_w', [mcpResult(fresh({ createdAt: iso(14 * 60_000) }), fresh({ id: 'INT-2427', url: 'https://linear.app/sectionai/issue/INT-2427/x', createdAt: iso(-30_000) }))]),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2426', 'INT-2427'])
  })

  it('a list_issues script reads every issue (no url) as seen, through an allSettled wrapper', () => {
    const reader = codexReader()
    const script = 'const results=await Promise.allSettled([\ntools.mcp__codex_apps__linear_list_issues({team:"INT"})]);\ntext(results[0]);'
    const { url: _a, ...a } = issue({ id: 'INT-690', title: 'Setup wizard richness', status: 'Todo', statusType: 'unstarted' })
    const { url: _b, ...b } = issue({ id: 'INT-691', title: 'Division names', status: 'Done', statusType: 'completed' })
    feedAll(reader, [
      execCall('call_WWrt', script),
      execOutput('call_WWrt', [{ status: 'fulfilled', value: mcpResult({ issues: [a, b], hasNextPage: false }) }]),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.url, t.status, t.statusType])).toEqual([
      ['INT-690', null, 'Todo', 'unstarted'],
      ['INT-691', null, 'Done', 'completed'],
    ])
  })

  it('several content items in one MCP result are all read', () => {
    const reader = codexReader()
    const script = 'text(await tools.mcp__codex_apps__linear_get_issue({id:"INT-2426"}));'
    feedAll(reader, [
      execCall('call_g', script),
      execOutput('call_g', [mcpResult('a note, not an issue', fresh(), fresh({ id: 'INT-2427', url: 'https://linear.app/sectionai/issue/INT-2427/x' }))]),
    ])
    expect(ticketsOf(reader).seen.map((t) => t.id)).toEqual(['INT-2426', 'INT-2427'])
    expect(ticketsOf(reader).created).toEqual([])
  })

  it('unwrapping is bounded: issues nested deeper than a few wrappers are not read', () => {
    let deep: unknown = fresh()
    for (let i = 0; i < 6; i++) deep = mcpResult(deep)
    expect(issuesFromResult(JSON.stringify(deep))).toEqual([])
    let shallow: unknown = fresh()
    for (let i = 0; i < 3; i++) shallow = mcpResult(shallow)
    expect(issuesFromResult(JSON.stringify(shallow)).map((t) => t.id)).toEqual(['INT-2426'])
  })

  it('a script naming no Linear tool of interest, or a custom tool other than exec, is ignored', () => {
    const reader = codexReader()
    feedAll(reader, [
      execCall('call_s', 'text(await tools.mcp__codex_apps__linear_search({query:"save issue"}));'),
      execOutput('call_s', [mcpResult(fresh())]),
      JSON.stringify({
        timestamp: iso(0),
        type: 'response_item',
        payload: { type: 'custom_tool_call', call_id: 'call_ap', name: 'apply_patch', input: '+ tools.mcp__codex_apps__linear_save_issue(...)' },
      }),
      execOutput('call_ap', [mcpResult(fresh())]),
    ])
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
  })

  it('a codex function_call naming the linear_-prefixed tool is read too', () => {
    const reader = codexReader()
    feedAll(reader, [
      codexCall('call_f', 'mcp__codex_apps__linear_save_issue', { team: 'INT', title: 'x' }),
      codexOutput('call_f', JSON.stringify(fresh())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2426'])
  })
})

describe('ToolCallLineReader: results without a url', () => {
  it('a get_issue result without a url is seen with url null', () => {
    const reader = claudeReader()
    const { url: _u, ...noUrl } = issue({ status: 'In Progress', statusType: 'started' })
    feedAll(reader, [claudeCall('toolu_g', 'mcp__linear__get_issue', { id: 'INT-2548' }), claudeResult('toolu_g', textBlocks(noUrl))])
    expect(ticketsOf(reader)).toEqual({
      created: [],
      seen: [
        {
          id: 'INT-2548',
          title: 'Vale 3P 1/9: move migrations',
          description: 'Atlas community edition cannot migrate views.',
          url: null,
          status: 'In Progress',
          statusType: 'started',
          updatedAt: '2026-11-12T16:28:48.598Z',
        },
      ],
    })
  })

  it('a creation without a url is dropped, and a present but foreign url drops a seen issue too', () => {
    const reader = claudeReader()
    const { url: _u, ...noUrl } = issue()
    feedAll(reader, [
      claudeCall('toolu_c', 'mcp__linear__save_issue', { team: 'Intelligence', title: 'x' }),
      claudeResult('toolu_c', textBlocks(noUrl)),
      claudeCall('toolu_l', 'mcp__linear__list_issues', {}),
      claudeResult('toolu_l', textBlocks({ issues: [issue({ url: 'https://evil.example/sectionai/issue/INT-2548' })] })),
    ])
    expect(ticketsOf(reader)).toEqual({ created: [], seen: [] })
  })
})

describe('ToolCallLineReader: lines from another session', () => {
  const PARENT = 'a36f47ca-0000-0000-0000-000000000000'
  const FORK = 'd24e839f-0000-0000-0000-000000000000'
  const withSession = (line: string, sessionId: string) => JSON.stringify({ ...JSON.parse(line), sessionId })

  it("a fork's inherited parent lines yield seen, its own lines created", () => {
    const reader = new ToolCallLineReader('claude', () => NOW, FORK)
    const b = issue({ id: 'INT-2549', url: 'https://linear.app/sectionai/issue/INT-2549/views' })
    feedAll(reader, [
      withSession(claudeCall('toolu_p', 'mcp__linear__save_issue', { title: 'parent' }), PARENT),
      withSession(claudeResult('toolu_p', textBlocks(issue())), PARENT),
      withSession(claudeCall('toolu_f', 'mcp__linear__save_issue', { title: 'fork' }), FORK),
      withSession(claudeResult('toolu_f', textBlocks(b)), FORK),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => t.id)).toEqual(['INT-2549'])
    expect(seen.map((t) => [t.id, t.url])).toEqual([['INT-2548', 'https://linear.app/sectionai/issue/INT-2548/vale-3p-19-move']])
  })

  it('pairing goes by the result line: a result under another sessionId is seen', () => {
    const reader = new ToolCallLineReader('claude', () => NOW, FORK)
    feedAll(reader, [
      withSession(claudeCall('toolu_x', 'mcp__linear__save_issue', { title: 'x' }), FORK),
      withSession(claudeResult('toolu_x', textBlocks(issue())), PARENT),
    ])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => t.id)).toEqual(['INT-2548'])
  })

  it('without a nativeRef, or on a line with no sessionId, creations count as before', () => {
    const plain = claudeReader()
    feedAll(plain, [
      withSession(claudeCall('toolu_x', 'mcp__linear__save_issue', { title: 'x' }), PARENT),
      withSession(claudeResult('toolu_x', textBlocks(issue())), PARENT),
    ])
    expect(ticketsOf(plain).created.map((t) => t.id)).toEqual(['INT-2548'])

    const scoped = new ToolCallLineReader('claude', () => NOW, FORK)
    feedAll(scoped, [claudeCall('toolu_y', 'mcp__linear__save_issue', { title: 'y' }), claudeResult('toolu_y', textBlocks(issue()))])
    expect(ticketsOf(scoped).created.map((t) => t.id)).toEqual(['INT-2548'])
  })
})

describe('resultTexts', () => {
  it('reads a string, text blocks, and an object holding either as its content or output (a Codex function output)', () => {
    expect(resultTexts('plain')).toEqual(['plain'])
    expect(resultTexts([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'input_text', text: 'b' }])).toEqual(['a', 'b'])
    expect(resultTexts({ content: 'ran', success: true })).toEqual(['ran'])
    expect(resultTexts({ output: [{ type: 'input_text', text: 'nested' }] })).toEqual(['nested'])
    expect(resultTexts({ content: { output: 'deeper' } })).toEqual(['deeper'])
  })

  it('is empty for anything holding no text', () => {
    for (const content of [null, undefined, 42, {}, { success: true }, [{ type: 'image' }]]) expect(resultTexts(content)).toEqual([])
  })
})

describe('issuesFromResult', () => {
  it('caps the title and makes the status one capped line', () => {
    const [t] = issuesFromResult(JSON.stringify(issue({ title: 't'.repeat(TICKET_TITLE_MAX + 40), status: `In\n  Progress ${'s'.repeat(80)}` })))
    expect(Array.from(t.title)).toHaveLength(TICKET_TITLE_MAX + 1)
    expect(t.title.endsWith('…')).toBe(true)
    expect(t.status!.startsWith('In Progress ss')).toBe(true)
    expect(t.status).not.toMatch(/\n/)
    expect(Array.from(t.status!)).toHaveLength(TICKET_STATUS_MAX)
    expect(t.status!.endsWith('…')).toBe(true)
    // A whitespace-only status is no status.
    expect(issuesFromResult(JSON.stringify(issue({ status: ' \n ' })))[0].status).toBeNull()
  })

  it('keeps only https pages on linear.app itself, since a click opens the url', () => {
    const hostile = [
      'https://evil.example/linear.app/sectionai/issue/INT-2548/x',
      'https://linear.app.evil.example/sectionai/issue/INT-2548/x',
      'https://evil.example/?u=linear.app/sectionai/issue/INT-2548',
      'http://linear.app/sectionai/issue/INT-2548/x',
      'https://user@linear.app/sectionai/issue/INT-2548/x',
      'javascript:alert(1)//linear.app/sectionai/issue/INT-2548',
      'not a url',
    ]
    for (const url of hostile) expect(issuesFromResult(JSON.stringify(issue({ url })))).toEqual([])
    expect(issuesFromResult(JSON.stringify(issue({ url: 'https://linear.app/sectionai/issue/INT-2548/vale?x=1' })))).toHaveLength(1)
  })

  it('reads a single issue, {issues}, {nodes}, and an array', () => {
    const b = issue({ id: 'INT-2549', url: 'https://linear.app/sectionai/issue/INT-2549/views' })
    expect(issuesFromResult(JSON.stringify(issue())).map((t) => t.id)).toEqual(['INT-2548'])
    expect(issuesFromResult(JSON.stringify({ issues: [issue(), b] })).map((t) => t.id)).toEqual(['INT-2548', 'INT-2549'])
    expect(issuesFromResult(JSON.stringify({ nodes: [b] })).map((t) => t.id)).toEqual(['INT-2549'])
    expect(issuesFromResult(JSON.stringify([issue(), b])).map((t) => t.id)).toEqual(['INT-2548', 'INT-2549'])
  })

  it('prefers identifier over id and reads a state object', () => {
    const [t] = issuesFromResult(
      JSON.stringify({
        id: '63ed0000-0000-0000-0000-000000000000',
        identifier: 'INT-2548',
        title: 'Vale',
        url: 'https://linear.app/sectionai/issue/INT-2548/vale',
        state: { name: 'In Progress', type: 'started' },
      }),
    )
    expect(t).toEqual({
      id: 'INT-2548',
      title: 'Vale',
      description: null,
      url: 'https://linear.app/sectionai/issue/INT-2548/vale',
      status: 'In Progress',
      statusType: 'started',
      updatedAt: null,
    })
  })

  it('drops an unknown state type and clips the description', () => {
    const [t] = issuesFromResult(JSON.stringify(issue({ statusType: 'paused', description: 'x'.repeat(TICKET_DESCRIPTION_MAX + 50) })))
    expect(t.statusType).toBeNull()
    expect(t.status).toBe('Backlog')
    // Capped by characters with an ellipsis, so the hover list shows it was cut.
    expect(Array.from(t.description!)).toHaveLength(TICKET_DESCRIPTION_MAX + 1)
    expect(t.description!.endsWith('\u2026')).toBe(true)
  })

  it('skips entries without a ticket id or title, and non-JSON text', () => {
    expect(issuesFromResult(JSON.stringify(issue({ id: 'not-an-id' })))).toEqual([])
    expect(issuesFromResult(JSON.stringify(issue({ title: undefined })))).toEqual([])
    expect(issuesFromResult('Could not find referenced Issue.')).toEqual([])
    expect(issuesFromResult('')).toEqual([])
  })
})

describe('ToolCallLineReader: round-2 exec rules', () => {
  const UUID = '0a7f3c2e-5b1d-4e8a-9c6f-2d4b8e1a7c30'

  it('a save_issue script that updates the issue by its uuid is seen, though Linear created it inside the window', () => {
    const reader = codexReader()
    const script = `text(await tools.mcp__codex_apps__linear_save_issue({id:"${UUID}",state:"Done"}));`
    feedAll(reader, [execCall('call_uuid', script), execOutput('call_uuid', [mcpResult(fresh({ uuid: UUID, status: 'Done', statusType: 'completed' }))])])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => [t.id, t.statusType])).toEqual([['INT-2426', 'completed']])
  })

  it('the API shape, uuid in `id` beside the identifier, is recognized too', () => {
    const reader = codexReader()
    const script = `text(await tools.mcp__codex_apps__linear_save_issue({id:"${UUID}",state:"Done"}));`
    const { uuid: _u, ...rest } = fresh()
    feedAll(reader, [execCall('call_api', script), execOutput('call_api', [mcpResult({ ...rest, id: UUID, identifier: 'INT-2426' })])])
    expect(ticketsOf(reader)).toMatchObject({ created: [], seen: [{ id: 'INT-2426' }] })
  })

  it('a batch printed whole from Promise.allSettled is read element by element, each a creation', () => {
    const reader = codexReader()
    const script =
      'const r=await Promise.allSettled([tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"a"}),' +
      'tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"b"})]);\ntext(r);'
    const second = fresh({ id: 'INT-2427', uuid: 'u-2427', url: 'https://linear.app/sectionai/issue/INT-2427/x' })
    feedAll(reader, [
      execCall('call_b', script),
      execOutput('call_b', [
        [
          { status: 'fulfilled', value: mcpResult(fresh()) },
          { status: 'rejected', reason: 'rate limited' },
          { status: 'fulfilled', value: mcpResult(second) },
        ],
      ]),
    ])
    expect(ticketsOf(reader)).toMatchObject({ created: [{ id: 'INT-2426' }, { id: 'INT-2427' }], seen: [] })
  })

  it('a batch printed whole from Promise.all (an array of MCP results) is read element by element', () => {
    const reader = codexReader()
    const script =
      'text(await Promise.all([tools.mcp__codex_apps__linear_get_issue({id:"INT-2426"}),tools.mcp__codex_apps__linear_get_issue({id:"INT-2427"})]));'
    const second = fresh({ id: 'INT-2427', uuid: 'u-2427', url: 'https://linear.app/sectionai/issue/INT-2427/x', status: 'Done', statusType: 'completed' })
    feedAll(reader, [execCall('call_all', script), execOutput('call_all', [[mcpResult(fresh()), mcpResult(second)]])])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => [t.id, t.statusType])).toEqual([
      ['INT-2426', 'started'],
      ['INT-2427', 'completed'],
    ])
  })

  it('a create tool named only in a regex or filter is no create call: a fresh issue a list returns is seen', () => {
    const shapes = [
      'const names=ALL_TOOLS.filter(x=>/linear_(list_issues|save_issue)/.test(x));\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"INT"}));',
      'const pick=Object.keys(tools).filter(k=>/linear.*(get_issue|save_issue)/.test(k));\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"INT"}));',
    ]
    for (const [i, script] of shapes.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_m${i}`, script), execOutput(`call_m${i}`, [mcpResult({ issues: [fresh({ createdAt: iso(5 * 60_000) })] })])])
      expect(ticketsOf(reader)).toMatchObject({ created: [], seen: [{ id: 'INT-2426' }] })
    }
  })

  it('a save_issue call whose argument carries an id (shorthand, quoted) or a spread, or is not a literal, is no create call', () => {
    const scripts = [
      'const id="x";text(await tools.mcp__codex_apps__linear_save_issue({id,state:"Done"}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({ "id": issueId, state: "Done" }));',
      'text(await tools.mcp__codex_apps__linear_save_issue({...base,state:"Done"}));',
      'text(await tools.mcp__codex_apps__linear_save_issue(args));',
    ]
    for (const [i, script] of scripts.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_n${i}`, script), execOutput(`call_n${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created).toEqual([])
    }
  })

  it('an id nested in the argument, or inside a string, does not make a creation an update; create_issue always creates', () => {
    const scripts = [
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"Fix the id: field, {id:1}",labels:[{id:"l1"}],project:{id:"p1"}}));',
      'text(await tools.mcp__codex_apps__linear_create_issue(args));',
    ]
    for (const [i, script] of scripts.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_c${i}`, script), execOutput(`call_c${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['INT-2426'])
    }
  })

  it('a value named id is no id key: save_issue({parentId: id, title}) is a create', () => {
    const scripts = [
      'const id=parent.id;text(await tools.mcp__codex_apps__linear_save_issue({parentId: id, title: t}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",parentId:id}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",field:"id"}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",parentId:flag ? id : null}));',
    ]
    for (const [i, script] of scripts.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_v${i}`, script), execOutput(`call_v${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id), script).toEqual(['INT-2426'])
    }
    // An id key in a key's place still makes it an update, after other keys and with spacing too.
    for (const [i, script] of [
      'text(await tools.mcp__codex_apps__linear_save_issue({parentId: id, id: issueId}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({ state: "Done", id }));',
      'text(await tools.mcp__codex_apps__linear_save_issue({\n  id : issueId,\n  state: "Done"\n}));',
    ].entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_k${i}`, script), execOutput(`call_k${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created, script).toEqual([])
    }
  })

  it('comments are skipped: an apostrophe in one opens no string, and a call commented out is no call', () => {
    const creates = [
      // An apostrophe in a comment inside the literal would swallow the rest of it as a string.
      'text(await tools.mcp__codex_apps__linear_save_issue({\n  team: "INT", // Chad\'s team\n  title: "Roadmap"\n}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({ /* Chad\'s team */ team: "INT", title: "Roadmap" }));',
      // `//` inside a string is no comment.
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"See https://linear.app/x"}));',
    ]
    for (const [i, script] of creates.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_cc${i}`, script), execOutput(`call_cc${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id), script).toEqual(['INT-2426'])
    }
    const notCreates = [
      // The apostrophe would otherwise hide the id key that follows it.
      "text(await tools.mcp__codex_apps__linear_save_issue({\n  // Chad's call\n  id: issueId, // the issue's id\n  state: \"Done\"\n}));",
      // A string's `//` must not hide the id key after it.
      'text(await tools.mcp__codex_apps__linear_save_issue({title:"https://x.y//z",id:issueId}));',
      // Calls commented out, beside a real read.
      '// tools.mcp__codex_apps__linear_create_issue(args)\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"INT"}));',
      '/* await tools.mcp__codex_apps__linear_save_issue({team:"INT",title:"x"}) */\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"INT"}));',
    ]
    for (const [i, script] of notCreates.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_cn${i}`, script), execOutput(`call_cn${i}`, [mcpResult({ issues: [fresh()] })])])
      expect(ticketsOf(reader), script).toMatchObject({ created: [], seen: [{ id: 'INT-2426' }] })
    }
  })

  it('each find carries its result line time and when Linear created it (else the line time)', () => {
    const reader = claudeReader()
    const { createdAt: _c, ...undated } = issue({ id: 'INT-2549', url: 'https://linear.app/sectionai/issue/INT-2549/x' })
    feedAll(reader, [
      claudeCall('toolu_c', 'mcp__linear__save_issue', { team: 'Intelligence', title: 'x' }, iso(10_000)),
      claudeResult('toolu_c', textBlocks(issue()), iso(9_000)),
      claudeCall('toolu_g', 'mcp__linear__get_issue', { id: 'INT-2549' }, iso(5_000)),
      claudeResult('toolu_g', textBlocks(undated), iso(4_000)),
      claudeCall('toolu_n', 'mcp__linear__get_issue', { id: 'INT-2549' }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_n', content: textBlocks(undated) }] } }),
    ])
    const { created, seen } = reader.finds()
    expect(created.map((f) => [f.ticket.id, f.at, f.createdAt])).toEqual([['INT-2548', NOW - 9_000, Date.parse('2026-11-12T16:28:48.598Z')]])
    expect(seen.map((f) => [f.ticket.id, f.at, f.createdAt])).toEqual([
      ['INT-2549', NOW - 4_000, NOW - 4_000],
      ['INT-2549', null, null],
    ])
  })
})
