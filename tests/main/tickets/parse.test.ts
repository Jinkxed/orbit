// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { issuesFromResult, resultTexts, TICKET_STATUS_MAX, TICKET_TITLE_MAX, ToolCallLineReader } from '../../../src/main/tickets/parse'
import { TICKET_DESCRIPTION_MAX } from '../../../src/shared/tickets'
import { linearEvent } from './linearFixtures'

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const UUID_SERVER = 'mcp__00000002-0000-4000-8000-000000000201'

const issue = (over: Record<string, unknown> = {}) => ({
  id: 'SAMPLE-7548',
  uuid: '63ed0000-0000-0000-0000-000000000000',
  title: 'Harbor: make imports resumable',
  description: 'Save the last completed batch to resume an import.',
  url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor-make-imports-resumable',
  createdAt: '2026-11-10T10:00:00.000Z',
  updatedAt: '2026-11-10T10:00:00.000Z',
  status: 'Backlog',
  statusType: 'backlog',
  team: 'Example Team',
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
      claudeCall('toolu_x', 'mcp__linear__save_issue', { team: 'Example Team', title: 'Harbor: make imports resumable' }),
      claudeResult('toolu_x', textBlocks(issue())),
    ])
    expect(ticketsOf(reader)).toEqual({
      created: [
        {
          id: 'SAMPLE-7548',
          title: 'Harbor: make imports resumable',
          description: 'Save the last completed batch to resume an import.',
          url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor-make-imports-resumable',
          status: 'Backlog',
          statusType: 'backlog',
          updatedAt: '2026-11-10T10:00:00.000Z',
        },
      ],
      seen: [],
    })
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('server name may be a UUID', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_x', `${UUID_SERVER}__save_issue`, { team: 'Example Team', title: 'x' }),
      claudeResult('toolu_x', textBlocks(issue())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7548'])
  })

  it('a plain string tool_result is read too', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_x', 'mcp__linear__create_issue', { title: 'x' }),
      claudeResult('toolu_x', JSON.stringify(issue())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7548'])
  })

  it('save_issue with id only updates', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_y', `${UUID_SERVER}__save_issue`, { id: 'SAMPLE-7548', state: 'In Progress' }),
      claudeResult('toolu_y', textBlocks(issue({ status: 'In Progress', statusType: 'started' }))),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.status, t.statusType])).toEqual([['SAMPLE-7548', 'In Progress', 'started']])
  })

  it('get_issue and update_issue results are seen, not created', () => {
    const reader = claudeReader()
    feedAll(reader, [
      claudeCall('toolu_a', 'mcp__linear__get_issue', { id: 'SAMPLE-7548' }),
      claudeResult('toolu_a', textBlocks(issue())),
      claudeCall('toolu_b', 'mcp__linear__update_issue', { id: 'SAMPLE-7548', stateId: 's' }),
      claudeResult('toolu_b', textBlocks(issue({ status: 'Done', statusType: 'completed' }))),
    ])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => t.statusType)).toEqual(['backlog', 'completed'])
  })

  it('list_issues result updates every issue', () => {
    const reader = claudeReader()
    const b = issue({ id: 'SAMPLE-7549', url: 'https://linear.app/example-workspace/issue/SAMPLE-7549/views', status: 'Done', statusType: 'completed' })
    feedAll(reader, [
      claudeCall('toolu_l', 'mcp__linear__list_issues', { team: 'Example Team' }),
      claudeResult('toolu_l', textBlocks({ issues: [issue(), b], hasNextPage: false })),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.statusType])).toEqual([
      ['SAMPLE-7548', 'backlog'],
      ['SAMPLE-7549', 'completed'],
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
      codexCall('call_abc', 'create_issue', { title: 'Harbor: make imports resumable' }, 'mcp__linear'),
      codexOutput('call_abc', [{ type: 'input_text', text: JSON.stringify(issue()) }]),
    ])
    expect(ticketsOf(reader).created.map((t) => [t.id, t.statusType])).toEqual([['SAMPLE-7548', 'backlog']])
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('codex names that embed the server, and string outputs, work too', () => {
    const reader = codexReader()
    feedAll(reader, [
      codexCall('call_1', 'mcp__linear__save_issue', { title: 'x' }),
      codexOutput('call_1', JSON.stringify(issue())),
      codexCall('call_2', 'mcp__linear__save_issue', { id: 'SAMPLE-7548', state: 'Done' }),
      codexOutput('call_2', JSON.stringify(issue({ status: 'Done', statusType: 'completed' }))),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => t.id)).toEqual(['SAMPLE-7548'])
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
      claudeResult('toolu_u', textBlocks(issue({ url: 'https://example.com/issue/SAMPLE-7548' }))),
      claudeCall('toolu_v', 'mcp__linear__save_issue', { title: 'y' }),
      claudeResult('toolu_v', textBlocks(issue({ url: 'https://linear.app/example-workspace/issue/SAMPLE-75484/other' }))),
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
    const b = issue({ id: 'SAMPLE-7549', url: 'https://linear.app/example-workspace/issue/SAMPLE-7549/views' })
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
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7548', 'SAMPLE-7549'])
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
    id: 'SAMPLE-7426',
    title: 'Harbor: keep category names when importing nested records',
    url: 'https://linear.app/example-workspace/issue/SAMPLE-7426/harbor-keep-category-names',
    createdAt: iso(1_000),
    updatedAt: iso(1_000),
    status: 'In Progress',
    statusType: 'started',
    ...over,
  })

describe('ToolCallLineReader: current Codex Linear connector', () => {
  const CREATE = 'mcp__codex_apps__linear_createissue'
  const RETRIEVE = 'mcp__codex_apps__linear_retrieveentities'
  const UUID = crypto.randomUUID()
  const OTHER_UUID = crypto.randomUUID()
  const ID = 'SAMPLE-7426'
  const TITLE = 'Preserve imported categories'
  const URL = 'https://linear.app/example-workspace/issue/SAMPLE-7426/preserve-imported-categories'
  const args = { team: { key: 'SAMPLE' }, title: TITLE }
  const retrieveArgs = { entities: [{ type: 'Issue', id: UUID }] }
  const receipt = { id: UUID, identifier: ID, title: TITLE }
  const entity = { ...receipt, entityName: 'Issue', url: URL, status: 'Backlog' }
  const createCall = (at = iso(3_000)) => codexCall('call_create', CREATE, args, undefined, at)
  const retrieveCall = () => codexCall('call_retrieve', RETRIEVE, retrieveArgs)
  const issueText = 'issue:\n' + ' id: ' + UUID + '\n title: ' + TITLE + '\n identifier: ' + ID
  const entityText = (value = entity) => ' -\n' + [
    ['id', value.id], ['type', 'Issue'], ['url', value.url], ['title', value.title], ['identifier', value.identifier],
    ['status', value.status], ['entityName', value.entityName],
  ].map(([key, field]) => '  ' + key + ': ' + field).join('\n')
  const entitiesText = 'entities:\n' + entityText()
  const envelope = (text: string, structuredContent?: unknown) => ({ content: textBlocks(text), structuredContent, isError: false })

  describe('native results for calls inside Codex scripts', () => {
    const thread = crypto.randomUUID()
    const read = (...lines: string[]) => {
      const reader = new ToolCallLineReader('codex', () => NOW, thread)
      feedAll(reader, lines)
      return reader.finds()
    }
    const event = (tool: string, result: unknown, item = {}, payload = {}) =>
      linearEvent(thread, iso(tool === 'linear.CreateIssue' ? 2_000 : 0), tool, result,
        { arguments: tool === 'linear.CreateIssue' ? args : retrieveArgs, ...item }, payload)
    const create = envelope(issueText, { issue: receipt })
    const lookup = envelope(entitiesText, { entities: [entity] })
    const created = event('linear.CreateIssue', create)
    const retrieved = event('linear.RetrieveEntities', lookup)

    const write = { actionName: 'CreateIssue', readOnlyHint: false }
    const confirmed = event('linear.CreateIssue', create, write)
    const doc = {
      id: 'issue:' + ID, title: TITLE, text: 'See SAMPLE-321', url: URL,
      metadata: { ...receipt, type: 'Issue', status: 'In Progress' },
    }
    const fetch = (document = doc, display = document, id = doc.id) =>
      event('linear.fetch', envelope(JSON.stringify(display), document), { arguments: { id } })

    it('links a confirmed native write once even when the connector returns no page', () => {
      expect(read(confirmed)).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, title: TITLE, url: null } }], seen: [] })
      expect(read(confirmed, confirmed).created).toEqual([])
      expect(read(event('linear.CreateIssue', create, { ...write, arguments: { title: 'Other' } })).created).toEqual([])
      expect(read(event('linear.CreateIssue', create, { ...write, readOnlyHint: true })).created).toEqual([])
      expect(read(event('linear.CreateIssue', create, write, { thread_id: crypto.randomUUID() })).created).toEqual([])
      expect(read(event('linear.CreateIssue', create, { ...write, status: 'failed' })).created).toEqual([])
      expect(read(event('linear.CreateIssue', envelope(issueText, { issue: { ...receipt, id: OTHER_UUID } }), write)).created).toEqual([])
    })

    it('uses a verified fetch page for a matching creation and treats a fetch alone as a read', () => {
      const found = { uuid: UUID, ticket: { id: ID, title: TITLE, status: 'In Progress', url: URL } }
      expect(read(confirmed, fetch())).toMatchObject({ created: [found], seen: [] })
      expect(read(created, fetch())).toMatchObject({ created: [found], seen: [] })
      expect(read(fetch())).toMatchObject({ created: [], seen: [found] })
    })

    it('rejects inconsistent or non-issue fetch documents and never reads identity from the body', () => {
      for (const bad of [
        fetch(doc, doc, 'issue:SAMPLE-321'), fetch({ ...doc, id: 'issue:SAMPLE-321' }),
        fetch({ ...doc, url: URL.replace(ID, 'SAMPLE-321') }),
        fetch({ ...doc, url: URL.replace('linear.app', 'other.example') }),
        fetch({ ...doc, metadata: { ...doc.metadata, type: 'Project' } }),
        fetch({ ...doc, metadata: { ...doc.metadata, id: OTHER_UUID } }),
        fetch(doc, { ...doc, url: URL.replace('example-workspace', 'other-workspace') }),
        fetch({ ...doc, url: '', text: URL }),
      ]) expect(read(created, bad)).toEqual({ created: [], seen: [] })
    })

    it('keeps the issue identity separate from team, milestone and assignee IDs on expanded lookups', () => {
      const fields = ['  priority: Normal', '  team:', '   id: ' + OTHER_UUID, '   key: SAMPLE',
        '  projectMilestone:', '   id: ' + OTHER_UUID, '  creator:', '   id: ' + OTHER_UUID,
        '  assignee:', '   id: ' + OTHER_UUID, '  trashed: false'].join('\n')
      const display = entitiesText.replace('  entityName:', fields + '\n  entityName:')
      const expanded = event('linear.RetrieveEntities', envelope(display, { entities: [{ ...entity, trashed: false }] }))
      expect(read(created, expanded).created).toMatchObject([{ uuid: UUID, ticket: { id: ID, url: URL } }])
      const trash = event('linear.RetrieveEntities', envelope(display, { entities: [{ ...entity, trashed: true }] }))
      expect(read(created, trash).created).toEqual([])
    })

    it('uses completed tool results even when the enclosing script prints only a summary', () => {
      const result = read(execCall('outer', 'await callConnector()'), created, retrieved, execOutput('outer', ['Saved']))
      expect(result).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, title: TITLE, url: URL } }], seen: [] })
      expect(read(retrieved)).toMatchObject({ created: [], seen: [{ uuid: UUID }] })
    })

    it('pairs a receipt only once when the script also forwards the same response', () => {
      const result = read(execCall('outer', 'text(await tools.' + CREATE + '({}))'), created,
        execOutput('outer', [create], iso(1_000)), execCall('lookup', 'text(await tools.' + RETRIEVE + '({}))'),
        retrieved, execOutput('lookup', [lookup]))
      expect(result.created.map(f => f.ticket.id)).toEqual([ID])
      expect(result.seen).toEqual([])
    })

    it('uses the creation title when the matching lookup selects only the link and status', () => {
      const page = { ...entity, title: undefined }
      const link = event('linear.RetrieveEntities', envelope(entitiesText.replace('  title: ' + TITLE + '\n', ''), { entities: [page] }))
      expect(read(created, link).created).toMatchObject([{ uuid: UUID, ticket: { id: ID, title: TITLE, url: URL } }])
      expect(read(link).created).toEqual([])
      expect(read(link).seen).toMatchObject([{ uuid: UUID, fallbackTitle: true, ticket: { id: ID, url: URL } }])
      const stale = event('linear.RetrieveEntities', envelope(entitiesText, { entities: [{ ...page, createdAt: iso(30 * 60_000) }] }))
      expect(read(created, stale)).toEqual({ created: [], seen: [] })
    })

    it('keeps independent calls ambiguous but allows a new receipt after expiry', () => {
      const direct = [createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000))]
      expect(read(...direct, ...direct, retrieved).created).toEqual([])
      expect(read(created, ...direct, retrieved).created).toEqual([])
      expect(read(direct[0], created, direct[1], retrieved).created).toEqual([])
      const old = linearEvent(thread, iso(20 * 60_000), 'linear.CreateIssue', create)
      expect(read(old, created, retrieved).created.map(f => f.ticket.id)).toEqual([ID])
    })

    it('matches each nested completion to at most one overlapping forwarder', () => {
      const forward = (id: string, tool: string) => execCall(id, 'text(await tools.' + tool + '({}))')
      const repeated = read(forward('a', CREATE), forward('b', CREATE), created,
        execOutput('a', [create]), execOutput('b', [create]), retrieved)
      expect(repeated.created).toEqual([])
      const second = { ...entity, id: OTHER_UUID, identifier: 'SAMPLE-899', url: URL.replace(ID, 'SAMPLE-899') }
      const other = envelope('entities:\n' + entityText(second), { entities: [second] })
      const pair = read(forward('a', RETRIEVE), forward('b', RETRIEVE), retrieved,
        event('linear.RetrieveEntities', other), execOutput('a', [lookup]), execOutput('b', [other]))
      expect(pair.seen.map(f => f.uuid)).toEqual([UUID, OTHER_UUID])
    })

    it.each([
      { server: 'other' }, { tool: 'linear.UpdateIssue' }, { type: 'CommandExecution' }, { appName: 'Other' },
      { status: 'failed' }, { status: 'inProgress' }, { error: { message: 'No' } },
      { result: { ...create, isError: true } }, { result: { ...create, structuredContent: null } },
      { result: envelope(issueText, { issue: { ...receipt, id: OTHER_UUID } }) },
    ])('rejects an invalid provider completion %j', item => {
      expect(read(event('linear.CreateIssue', create, item), retrieved).created).toEqual([])
    })

    it.each([{ type: 'item_started' }, { thread_id: crypto.randomUUID() }, { thread_id: null }])(
      'rejects a missing or foreign completion scope on either half %j', payload => {
        expect(read(event('linear.CreateIssue', create, {}, payload), retrieved).created).toEqual([])
        expect(read(created, event('linear.RetrieveEntities', lookup, {}, payload)).created).toEqual([])
      },
    )
  })

  it('ignores nested lookup descriptions and label IDs without accepting embedded ticket evidence', () => {
    const reader = codexReader()
    const nested = [
      '  archivedAt: null', '  project:', '   id: ' + OTHER_UUID, '   name: Example',
      '  description: |', '   Notes', '   identifier: SAMPLE-329', '   url: https://linear.app/sample/issue/SAMPLE-329',
      '  labels:', '   -', '    id: ' + OTHER_UUID, '    name: Feature',
    ].join('\n')
    const text = entitiesText.replace('  entityName:', nested + '\n  entityName:')
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(text, { entities: [{ ...entity, archivedAt: null }] })),
    ])
    expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, url: URL } }], seen: [] })
  })

  it.each([false, true])('reads the indented connector envelopes from wrapped output (exec %s)', (exec) => {
    const reader = codexReader()
    const createResult = envelope(issueText)
    const retrieveResult = envelope(entitiesText)
    const lines = exec ? [
      execCall('call_create', 'text(await tools.' + CREATE + '(' + JSON.stringify(args) + '));', iso(3_000)),
      execOutput('call_create', [createResult], iso(2_000)),
      execCall('call_retrieve', 'text(await tools.' + RETRIEVE + '(' + JSON.stringify(retrieveArgs) + '));'),
      execOutput('call_retrieve', [retrieveResult]),
    ] : [
      createCall(), codexOutput('call_create', textBlocks(createResult), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks(retrieveResult)),
    ]
    const end = feedAll(reader, lines)
    expect(reader.finds()).toMatchObject({
      created: [{ uuid: UUID, createdAt: NOW - 2_000, ticket: { id: ID, title: TITLE, url: URL, status: 'Backlog' } }],
      seen: [],
    })
    expect(reader.resumeAt(end)).toBe(end)
  })

  it('uses structured fields once when the indented display mirrors the same issue identity', () => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText, { issue: receipt }), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(entitiesText, {
        entities: [{ ...entity, title: 'Canonical title', status: 'In Progress', statusType: 'started' }],
      })),
    ])
    expect(reader.finds()).toMatchObject({
      created: [{ uuid: UUID, ticket: { id: ID, title: 'Canonical title', status: 'In Progress', statusType: 'started', url: URL } }],
      seen: [],
    })
  })

  it('uses verified structured content alongside ordinary display prose', () => {
    const reader = codexReader()
    feedAll(reader, [createCall(), codexOutput('call_create', envelope('Created one issue.', { issue: entity }))])
    expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, url: URL } }], seen: [] })
  })

  it('does not fill a missing structured URL with a display-only URL', () => {
    const reader = codexReader()
    const display = issueText + '\n url: ' + URL
    const end = feedAll(reader, [createCall(), codexOutput('call_create', envelope(display, { issue: receipt }), iso(2_000))])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
    expect(reader.resumeAt(end)).toBe(end)
    expect(reader.stateAt(end, false)?.receipts).toHaveLength(1)
  })

  it('takes each unambiguous issue from a multi-entity result', () => {
    const reader = codexReader()
    const second = { ...entity, id: OTHER_UUID, identifier: 'SAMPLE-7427', url: URL.replace(ID, 'SAMPLE-7427') }
    const result = 'entities:\n' + entityText() + '\n' + entityText(second)
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(result, { entities: [second, entity] })),
    ])
    expect(reader.finds()).toMatchObject({
      created: [{ uuid: UUID, ticket: { id: ID, url: URL } }],
      seen: [{ uuid: OTHER_UUID, ticket: { id: second.identifier, url: second.url } }],
    })
  })

  it('rejects colliding entities while retaining unrelated issues in the same result', () => {
    const reader = codexReader()
    const unrelated = {
      ...entity, id: crypto.randomUUID(), identifier: 'SAMPLE-7427', url: URL.replace(ID, 'SAMPLE-7427'),
    }
    const collision = { ...entity, id: OTHER_UUID, url: URL.replace('linear.app', 'example.invalid') }
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(
        'entities:\n' + entityText() + '\n' + entityText(collision) + '\n' + entityText(unrelated),
      )),
    ])
    expect(reader.finds()).toMatchObject({ created: [], seen: [{ ticket: { id: unrelated.identifier } }] })
  })

  it.each([
    issueText.replace('\n id:', '\n  id:'),
    issueText.replace('\n title:', '\n\ttitle:'),
    issueText + '\n identifier: SAMPLE-9999',
    'Quoted from the request:\n' + issueText,
    issueText + '\nentities:\n' + entityText(),
  ])('rejects malformed or embedded creation envelopes (%j)', (text) => {
    const reader = codexReader()
    const end = feedAll(reader, [createCall(), codexOutput('call_create', envelope(text), iso(2_000))])
    expect(reader.resumeAt(end)).toBe(end)
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', envelope(entitiesText))], end)
    expect(reader.finds().created).toEqual([])
  })

  it.each([
    entitiesText.replace('\n -\n', '\n  -\n'),
    entitiesText.replace('\n  url:', '\n url:'),
    entitiesText + '\n -',
    entitiesText.replace('type: Issue', 'type: Project'),
    entitiesText + '\n  url: ' + URL,
  ])('rejects malformed or contradictory retrieval envelopes (%j)', (text) => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(text)),
    ])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
  })

  it.each([
    { ...envelope(issueText, { issue: receipt }), isError: true },
    envelope(issueText, { issue: receipt, success: false }),
    envelope(issueText, { issue: receipt, entities: [entity] }),
    envelope(issueText, { issue: { ...receipt, id: OTHER_UUID } }),
    envelope(issueText + '\n identifier: SAMPLE-9999', { issue: receipt }),
    envelope('Error: write refused', { issue: receipt }),
    envelope('Identifier: ' + ID + '\nIdentifier: SAMPLE-8888', { issue: entity }),
    { content: [{ ...textBlocks(issueText)[0], is_error: true }], structuredContent: { issue: receipt } },
    { content: [...textBlocks(issueText), ...textBlocks(issueText)], structuredContent: { issue: receipt } },
  ])('rejects error or ambiguous create envelopes (%j)', (output) => {
    const reader = codexReader()
    const end = feedAll(reader, [createCall(), codexOutput('call_create', output, iso(2_000))])
    expect(reader.resumeAt(end)).toBe(end)
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', envelope(entitiesText))], end)
    expect(reader.finds().created).toEqual([])
  })

  it('rejects a different workspace URL in a second representation of the same issue', () => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', envelope(issueText), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', envelope(entitiesText, {
        entities: [{ ...entity, url: URL.replace('example-workspace', 'other-workspace') }],
      })),
    ])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
  })

  it('does not use an echoed identity in creation arguments or a conflicting connector namespace', () => {
    const output = codexOutput('call_create', envelope(issueText), iso(2_000))
    const parsed = JSON.parse(output)
    for (const lines of [
      [codexCall('call_create', CREATE, { ...args, description: issueText }, undefined, iso(3_000)), output],
      [codexCall('call_create', 'linear.CreateIssue', args, 'other', iso(3_000)), output],
      [createCall(), JSON.stringify({ ...parsed, payload: { ...parsed.payload, namespace: 'other' } })],
    ]) {
      const reader = codexReader()
      feedAll(reader, [
        ...lines,
        retrieveCall(), codexOutput('call_retrieve', envelope(entitiesText)),
      ])
      expect(reader.finds()).toMatchObject({ created: [], seen: [{ uuid: UUID }] })
    }
  })

  it.each<[string, string | undefined]>([[CREATE, undefined], ['linear.CreateIssue', undefined], ['CreateIssue', 'linear']])(
    'reads a complete direct creation from %s', (name, namespace) => {
      const reader = codexReader()
      feedAll(reader, [codexCall('call_create', name, args, namespace), codexOutput('call_create', textBlocks(entity))])
      expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, title: TITLE, url: URL } }], seen: [] })
    },
  )

  it('keeps compact evidence at the forward offset until a later read reaches the lookup', () => {
    const reader = codexReader()
    const from = 200
    const creation = [createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000))]
    const end = feedAll(reader, creation, from)
    expect(reader.finds()).toEqual({ created: [], seen: [] })
    expect(reader.resumeAt(end)).toBe(end)
    expect(reader.stateAt(from, true)).toBeUndefined()
    expect(reader.stateAt(end, true)?.receipts).toHaveLength(1)
    const replay = new ToolCallLineReader('codex', () => NOW, undefined, reader.stateAt(end, false))
    const replayEnd = feedAll(replay, [
      codexCall('call_retrieve', 'RetrieveEntities', retrieveArgs, 'linear'),
      codexOutput('call_retrieve', textBlocks({ entities: [entity] })),
    ], reader.resumeAt(end))
    expect(replay.finds()).toMatchObject({
      created: [{ at: NOW, createdAt: NOW - 2_000, uuid: UUID, ticket: { id: ID, title: TITLE, url: URL, status: 'Backlog' } }],
      seen: [],
    })
    expect(replay.resumeAt(replayEnd)).toBe(replayEnd)
    expect(replay.stateAt(replayEnd, false)).toBeUndefined()
  })

  it('matches a forwarded exec response and a later forwarded lookup with field-only text', () => {
    const reader = codexReader()
    const create = `const result = await tools.${CREATE}(${JSON.stringify(args)});\ntext(result);`
    const retrieve = `text(await tools["linear.RetrieveEntities"](${JSON.stringify(retrieveArgs)}));`
    const wrapper = (text: string) => ({ content: [{ type: 'text', text }], isError: false })
    feedAll(reader, [
      execCall('call_create', create, iso(3_000)),
      execOutput('call_create', [wrapper(`ID: ${UUID}\nIdentifier: ${ID}\nTitle: ${TITLE}`)], iso(2_000)),
      execCall('call_retrieve', retrieve),
      execOutput('call_retrieve', [wrapper(`EntityName: Issue\nID: ${UUID}\nIdentifier: ${ID}\nTitle: ${TITLE}\nURL: ${URL}`)]),
    ])
    expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, title: TITLE, url: URL } }], seen: [] })
  })

  it('takes the title from the lookup when the structured creation result carried only identity', () => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', { content: [], structuredContent: { id: UUID, identifier: ID } }, iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks([entity])),
    ])
    expect(reader.finds().created).toMatchObject([{ uuid: UUID, ticket: { id: ID, title: TITLE, url: URL } }])
  })

  it.each([
    { id: OTHER_UUID },
    { id: ID },
    { identifier: 'SAMPLE-74260', url: URL.replace(ID, 'SAMPLE-74260') },
    { url: URL.replace('example-workspace', 'another-workspace'), id: OTHER_UUID },
    { url: URL.replace('linear.app', 'linear.app.example') },
    { url: URL.replace(ID, 'SAMPLE-74260') },
    { url: undefined },
    { entityName: 'IssueDraft' },
    { trashed: true },
    { createdAt: iso(30 * 60_000) },
  ])('does not credit an unrelated or unverified lookup %j', (over) => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks({ entities: [{ ...entity, ...over }] })),
    ])
    expect(reader.finds().created).toEqual([])
  })

  it('requires matching stored identity for a lookup without a URL and ignores one without either', () => {
    const reader = codexReader()
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', textBlocks({ ...entity, url: null, id: ID }))])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', textBlocks({ ...entity, url: null, status: 'Done' }))])
    expect(reader.finds()).toMatchObject({ created: [], seen: [{ uuid: UUID, onlyIfKnown: true, ticket: { url: null, status: 'Done' } }] })
  })

  it('matches a moved receipt only with both the original identifier and the stable ID', () => {
    const moved = { ...entity, identifier: 'NEW-83', url: URL.replace(ID, 'NEW-83'), previousIdentifiers: [ID] }
    for (const id of [UUID, OTHER_UUID]) {
      const reader = codexReader()
      feedAll(reader, [createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000)),
        retrieveCall(), codexOutput('call_retrieve', textBlocks({ entities: [{ ...moved, id }] }))])
      expect(reader.finds().created.map(f => f.ticket.id)).toEqual(id === UUID ? ['NEW-83'] : [])
    }
  })

  it('keeps inherited Codex creations out of a fork across scan boundaries', () => {
    const fork = crypto.randomUUID()
    const header = new ToolCallLineReader('codex', () => NOW, fork)
    const end = feedAll(header, [JSON.stringify({ type: 'session_meta', timestamp: iso(1_000),
      payload: { id: fork, parent_thread_id: UUID } })])
    const resumed = new ToolCallLineReader('codex', () => NOW, fork, header.stateAt(end, true))
    feedAll(resumed, [createCall(), codexOutput('call_create', textBlocks(entity), iso(2_000)),
      createCall(iso(500)), codexOutput('call_create', textBlocks({ ...entity, id: OTHER_UUID }))], end)
    expect(resumed.finds().created.map(f => f.uuid)).toEqual([OTHER_UUID])
  })

  it('waits for local thread evidence after an undated inherited Codex header', () => {
    const fork = crypto.randomUUID()
    const meta = (id: string) => JSON.stringify({ type: 'session_meta', payload: { id } })
    const header = new ToolCallLineReader('codex', () => NOW, fork)
    const end = feedAll(header, [meta(fork), meta(UUID)])
    const resumed = new ToolCallLineReader('codex', () => NOW, fork, header.stateAt(end, true))
    const usage = (id: string) => JSON.stringify({ type: 'token_usage_record', payload: { thread_id: id } })
    feedAll(resumed, [usage(UUID), createCall(), codexOutput('call_create', textBlocks(entity)),
      usage(fork), createCall(), codexOutput('call_create', textBlocks({ ...entity, id: OTHER_UUID }))], end)
    expect(resumed.finds().created.map(f => f.uuid)).toEqual([OTHER_UUID])
  })

  it('accepts the matching output name without repeating the namespace of an authorized call', () => {
    const reader = codexReader()
    const output = JSON.parse(codexOutput('call_create', textBlocks(entity)))
    output.payload.name = 'CreateIssue'
    feedAll(reader, [codexCall('call_create', 'CreateIssue', args, 'linear'), JSON.stringify(output)])
    expect(reader.finds().created.map(f => f.uuid)).toEqual([UUID])
  })

  it('checks the identity after a large indented description even without a workflow type', () => {
    const canceled = { ...entity, status: 'cancelled' }
    const display = 'entities:\n' + entityText(canceled).replace('  id:', '  description: |\n   ' + 'a'.repeat(17_000) + '\n  id:')
    for (const id of [UUID, OTHER_UUID]) {
      const reader = codexReader()
      feedAll(reader, [createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000)),
        retrieveCall(), codexOutput('call_retrieve', envelope(display.replace(UUID, id), { entities: [canceled] }))])
      expect(reader.finds().created.map(f => f.ticket.status)).toEqual(id === UUID ? ['cancelled'] : [])
    }
  })

  it('leaves a lookup for the same key and title unattached when creation supplied no stable ID', () => {
    const reader = codexReader()
    feedAll(reader, [
      createCall(), codexOutput('call_create', textBlocks({ identifier: ID, title: TITLE }), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks(entity)),
    ])
    expect(reader.finds()).toMatchObject({ created: [], seen: [{ uuid: UUID, ticket: { id: ID } }] })
  })

  it('does not promote a key with competing creation receipts or lookup entities', () => {
    const creation = [createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000))]
    const cases = [
      [...creation, codexCall('call_other', CREATE, args), codexOutput('call_other', textBlocks({ ...receipt, id: OTHER_UUID })),
        retrieveCall(), codexOutput('call_retrieve', textBlocks(entity))],
      [...creation, retrieveCall(), codexOutput('call_retrieve', textBlocks({ entities: [entity, { ...entity, id: OTHER_UUID }] }))],
    ]
    for (const lines of cases) {
      const reader = codexReader()
      feedAll(reader, lines)
      expect(reader.finds().created).toEqual([])
    }
  })

  it.each([true, false])('preserves a conflict across a rewind between calls (first result delayed %s)', delayed => {
    const reader = codexReader()
    const first = codexOutput('call_create', textBlocks(receipt), iso(delayed ? 0 : 2_000))
    const start = feedAll(reader, delayed ? [createCall()] : [createCall(), first])
    const tail = [
      codexCall('unanswered', RETRIEVE, retrieveArgs),
      codexCall('other', CREATE, args), codexOutput('other', textBlocks({ ...receipt, id: OTHER_UUID })),
      ...(delayed ? [first] : []),
    ]
    const end = feedAll(reader, tail, start)
    const next = reader.resumeAt(end)
    expect(next).toBe(start)
    const replay = new ToolCallLineReader('codex', () => NOW, undefined, reader.stateAt(next, false))
    feedAll(replay, [...tail, retrieveCall(), codexOutput('call_retrieve', textBlocks({ ...entity, id: OTHER_UUID }))], next)
    expect(replay.finds().created).toEqual([])
  })

  it('keeps workflow states separate from failed tool envelopes', () => {
    const reader = codexReader()
    const canceled = { ...entity, status: 'cancelled', statusType: 'canceled' }
    feedAll(reader, [
      createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks({ entities: [canceled] })),
      codexCall('failed', CREATE, args), codexOutput('failed', textBlocks({ status: 'failed', issue: canceled })),
    ])
    expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, statusType: 'canceled' } }], seen: [] })
  })

  it('keeps a conflicting lookup from claiming the key before a verified lookup arrives', () => {
    const reader = codexReader()
    const end = feedAll(reader, [
      createCall(), codexOutput('call_create', textBlocks(receipt), iso(2_000)),
      retrieveCall(), codexOutput('call_retrieve', textBlocks({ ...entity, id: OTHER_UUID })),
    ])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
    feedAll(reader, [
      codexCall('call_correct', RETRIEVE, retrieveArgs), codexOutput('call_correct', textBlocks(entity)),
    ], end)
    expect(reader.finds()).toMatchObject({ created: [{ uuid: UUID, ticket: { id: ID, url: URL } }], seen: [] })
  })

  it('expires unresolved compact results and does not join a distant retrieval', () => {
    const reader = codexReader()
    const end = feedAll(reader, [createCall(iso(16 * 60_000)),
      codexOutput('call_create', textBlocks(receipt), iso(16 * 60_000)),
    ])
    expect(reader.resumeAt(end)).toBe(end)
    expect(reader.stateAt(end, false)).toBeUndefined()
    expect(reader.stateAt(end, true)?.receipts).toHaveLength(1)
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', textBlocks(entity))], end)
    expect(reader.finds().created).toEqual([])
  })

  it('ignores tool mentions, differently scoped names, and ambiguous exec output', () => {
    const scripts = [
      `text("await tools.${CREATE}(args)");`,
      `// await tools.${CREATE}(args)\ntext(payload);`,
      `text(/tools.${CREATE}\\(/);`,
      `await tools.${CREATE}(args); text(otherResult);`,
      `await tools.${CREATE}(args); text(await tools.${RETRIEVE}(query));`,
    ]
    const reader = codexReader()
    feedAll(reader, [
      codexCall('call_jira', 'CreateIssue', args, 'jira'), codexOutput('call_jira', textBlocks(entity)),
      codexCall('call_other', 'mcp__other__linear_createissue', args), codexOutput('call_other', textBlocks(entity)),
      ...scripts.flatMap((script, i) => [execCall(`call_m${i}`, script), execOutput(`call_m${i}`, [mcpResult(entity)])]),
    ])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
  })

  it.each([
    { isError: true, content: textBlocks(receipt) },
    { success: false, issue: receipt },
    { ...receipt, error: 'write refused' },
    textBlocks(`Write refused\nID: ${UUID}\nIdentifier: ${ID}\nTitle: ${TITLE}`),
    textBlocks(`ID: ${UUID}\nIdentifier: ${ID}\nTitle: ${TITLE}\nIdentifier: SAMPLE-9999`),
    { ...receipt, url: 'https://example.com/issue/SAMPLE-7426' },
    { ...receipt, uuid: OTHER_UUID },
  ])('does not accept failed, malformed, or contradictory creation evidence %j', (output) => {
    const reader = codexReader()
    const end = feedAll(reader, [createCall(), codexOutput('call_create', output, iso(2_000))])
    expect(reader.resumeAt(end)).toBe(end)
    feedAll(reader, [retrieveCall(), codexOutput('call_retrieve', textBlocks(entity))], end)
    expect(reader.finds()).toMatchObject({ created: [], seen: [{ ticket: { id: ID } }] })
  })

  it('discards a creation when an unrelated call reuses its call ID', () => {
    const reader = codexReader()
    feedAll(reader, [createCall(), codexCall('call_create', 'unrelated', {}), codexOutput('call_create', textBlocks(entity))])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
  })

  it('discards a failed exec even when its output contains a complete issue', () => {
    const reader = codexReader()
    const end = feedAll(reader, [
      execCall('call_create', `text(await tools.${CREATE}(${JSON.stringify(args)}));`),
      execOutput('call_create', [mcpResult(entity)]).replace('Script completed', 'Script failed'),
    ])
    expect(reader.finds()).toEqual({ created: [], seen: [] })
    expect(reader.resumeAt(end)).toBe(end)
  })
})

const SAVE_SCRIPT =
  'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"Harbor: keep category names",state:"In Progress",priority:2}));\n' +
  'text(await tools.exec_command({cmd:"cat packages/design-system/src/Field/Field.tsx | head -150"}));'

describe('ToolCallLineReader: Codex exec scripts', () => {
  it('a save_issue script with a fresh issue in an MCP-wrapped output is created', () => {
    const reader = codexReader()
    const end = feedAll(reader, [execCall('call_RGbc', SAVE_SCRIPT), execOutput('call_RGbc', [mcpResult(fresh())])])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => [t.id, t.url, t.status, t.statusType])).toEqual([
      ['SAMPLE-7426', 'https://linear.app/example-workspace/issue/SAMPLE-7426/harbor-keep-category-names', 'In Progress', 'started'],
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
    const script = 'text(await tools.mcp__codex_apps__linear_save_issue({id:"SAMPLE-7426",state:"Done"}));'
    feedAll(reader, [execCall('call_u', script), execOutput('call_u', [mcpResult(fresh({ status: 'Done', statusType: 'completed' }))])])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.statusType])).toEqual([['SAMPLE-7426', 'completed']])
  })

  it('a script naming a longer id that shares the prefix does not name the issue', () => {
    const reader = codexReader()
    const script = 'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"Follow-up to SAMPLE-74260"}));'
    feedAll(reader, [execCall('call_p', script), execOutput('call_p', [mcpResult(fresh())])])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7426'])
  })

  it('an issue Linear created long before the output is seen, even from a save_issue script', () => {
    const reader = codexReader()
    feedAll(reader, [
      execCall('call_o', SAVE_SCRIPT),
      execOutput('call_o', [mcpResult(fresh({ createdAt: iso(16 * 60_000) }), fresh({ id: 'SAMPLE-7427', url: 'https://linear.app/example-workspace/issue/SAMPLE-7427/x', createdAt: iso(-2 * 60_000) }))]),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => t.id)).toEqual(['SAMPLE-7426', 'SAMPLE-7427'])
  })

  it('an issue created inside the window (up to a minute after the output, for skew) is created', () => {
    const reader = codexReader()
    feedAll(reader, [
      execCall('call_w', SAVE_SCRIPT),
      execOutput('call_w', [mcpResult(fresh({ createdAt: iso(14 * 60_000) }), fresh({ id: 'SAMPLE-7427', url: 'https://linear.app/example-workspace/issue/SAMPLE-7427/x', createdAt: iso(-30_000) }))]),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7426', 'SAMPLE-7427'])
  })

  it('a list_issues script reads every issue (no url) as seen, through an allSettled wrapper', () => {
    const reader = codexReader()
    const script = 'const results=await Promise.allSettled([\ntools.mcp__codex_apps__linear_list_issues({team:"SAMPLE"})]);\ntext(results[0]);'
    const { url: _a, ...a } = issue({ id: 'SAMPLE-5690', title: 'Setup wizard richness', status: 'Todo', statusType: 'unstarted' })
    const { url: _b, ...b } = issue({ id: 'SAMPLE-5691', title: 'Import categories', status: 'Done', statusType: 'completed' })
    feedAll(reader, [
      execCall('call_WWrt', script),
      execOutput('call_WWrt', [{ status: 'fulfilled', value: mcpResult({ issues: [a, b], hasNextPage: false }) }]),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created).toEqual([])
    expect(seen.map((t) => [t.id, t.url, t.status, t.statusType])).toEqual([
      ['SAMPLE-5690', null, 'Todo', 'unstarted'],
      ['SAMPLE-5691', null, 'Done', 'completed'],
    ])
  })

  it('several content items in one MCP result are all read', () => {
    const reader = codexReader()
    const script = 'text(await tools.mcp__codex_apps__linear_get_issue({id:"SAMPLE-7426"}));'
    feedAll(reader, [
      execCall('call_g', script),
      execOutput('call_g', [mcpResult('a note, not an issue', fresh(), fresh({ id: 'SAMPLE-7427', url: 'https://linear.app/example-workspace/issue/SAMPLE-7427/x' }))]),
    ])
    expect(ticketsOf(reader).seen.map((t) => t.id)).toEqual(['SAMPLE-7426', 'SAMPLE-7427'])
    expect(ticketsOf(reader).created).toEqual([])
  })

  it('unwrapping is bounded: issues nested deeper than a few wrappers are not read', () => {
    let deep: unknown = fresh()
    for (let i = 0; i < 6; i++) deep = mcpResult(deep)
    expect(issuesFromResult(JSON.stringify(deep))).toEqual([])
    let shallow: unknown = fresh()
    for (let i = 0; i < 3; i++) shallow = mcpResult(shallow)
    expect(issuesFromResult(JSON.stringify(shallow)).map((t) => t.id)).toEqual(['SAMPLE-7426'])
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
      codexCall('call_f', 'mcp__codex_apps__linear_save_issue', { team: 'SAMPLE', title: 'x' }),
      codexOutput('call_f', JSON.stringify(fresh())),
    ])
    expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7426'])
  })
})

describe('ToolCallLineReader: results without a url', () => {
  it('a get_issue result without a url is seen with url null', () => {
    const reader = claudeReader()
    const { url: _u, ...noUrl } = issue({ status: 'In Progress', statusType: 'started' })
    feedAll(reader, [claudeCall('toolu_g', 'mcp__linear__get_issue', { id: 'SAMPLE-7548' }), claudeResult('toolu_g', textBlocks(noUrl))])
    expect(ticketsOf(reader)).toEqual({
      created: [],
      seen: [
        {
          id: 'SAMPLE-7548',
          title: 'Harbor: make imports resumable',
          description: 'Save the last completed batch to resume an import.',
          url: null,
          status: 'In Progress',
          statusType: 'started',
          updatedAt: '2026-11-10T10:00:00.000Z',
        },
      ],
    })
  })

  it('a creation without a url is dropped, and a present but foreign url drops a seen issue too', () => {
    const reader = claudeReader()
    const { url: _u, ...noUrl } = issue()
    feedAll(reader, [
      claudeCall('toolu_c', 'mcp__linear__save_issue', { team: 'Example Team', title: 'x' }),
      claudeResult('toolu_c', textBlocks(noUrl)),
      claudeCall('toolu_l', 'mcp__linear__list_issues', {}),
      claudeResult('toolu_l', textBlocks({ issues: [issue({ url: 'https://evil.example/example-workspace/issue/SAMPLE-7548' })] })),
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
    const b = issue({ id: 'SAMPLE-7549', url: 'https://linear.app/example-workspace/issue/SAMPLE-7549/views' })
    feedAll(reader, [
      withSession(claudeCall('toolu_p', 'mcp__linear__save_issue', { title: 'parent' }), PARENT),
      withSession(claudeResult('toolu_p', textBlocks(issue())), PARENT),
      withSession(claudeCall('toolu_f', 'mcp__linear__save_issue', { title: 'fork' }), FORK),
      withSession(claudeResult('toolu_f', textBlocks(b)), FORK),
    ])
    const { created, seen } = ticketsOf(reader)
    expect(created.map((t) => t.id)).toEqual(['SAMPLE-7549'])
    expect(seen.map((t) => [t.id, t.url])).toEqual([['SAMPLE-7548', 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor-make-imports-resumable']])
  })

  it('pairing goes by the result line: a result under another sessionId is seen', () => {
    const reader = new ToolCallLineReader('claude', () => NOW, FORK)
    feedAll(reader, [
      withSession(claudeCall('toolu_x', 'mcp__linear__save_issue', { title: 'x' }), FORK),
      withSession(claudeResult('toolu_x', textBlocks(issue())), PARENT),
    ])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => t.id)).toEqual(['SAMPLE-7548'])
  })

  it('without a nativeRef, or on a line with no sessionId, creations count as before', () => {
    const plain = claudeReader()
    feedAll(plain, [
      withSession(claudeCall('toolu_x', 'mcp__linear__save_issue', { title: 'x' }), PARENT),
      withSession(claudeResult('toolu_x', textBlocks(issue())), PARENT),
    ])
    expect(ticketsOf(plain).created.map((t) => t.id)).toEqual(['SAMPLE-7548'])

    const scoped = new ToolCallLineReader('claude', () => NOW, FORK)
    feedAll(scoped, [claudeCall('toolu_y', 'mcp__linear__save_issue', { title: 'y' }), claudeResult('toolu_y', textBlocks(issue()))])
    expect(ticketsOf(scoped).created.map((t) => t.id)).toEqual(['SAMPLE-7548'])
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
      'https://evil.example/linear.app/example-workspace/issue/SAMPLE-7548/x',
      'https://linear.app.evil.example/example-workspace/issue/SAMPLE-7548/x',
      'https://evil.example/?u=linear.app/example-workspace/issue/SAMPLE-7548',
      'http://linear.app/example-workspace/issue/SAMPLE-7548/x',
      'https://user@linear.app/example-workspace/issue/SAMPLE-7548/x',
      'javascript:alert(1)//linear.app/example-workspace/issue/SAMPLE-7548',
      'not a url',
    ]
    for (const url of hostile) expect(issuesFromResult(JSON.stringify(issue({ url })))).toEqual([])
    expect(issuesFromResult(JSON.stringify(issue({ url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor?x=1' })))).toHaveLength(1)
  })

  it('reads a single issue, {issues}, {nodes}, and an array', () => {
    const b = issue({ id: 'SAMPLE-7549', url: 'https://linear.app/example-workspace/issue/SAMPLE-7549/views' })
    expect(issuesFromResult(JSON.stringify(issue())).map((t) => t.id)).toEqual(['SAMPLE-7548'])
    expect(issuesFromResult(JSON.stringify({ issues: [issue(), b] })).map((t) => t.id)).toEqual(['SAMPLE-7548', 'SAMPLE-7549'])
    expect(issuesFromResult(JSON.stringify({ nodes: [b] })).map((t) => t.id)).toEqual(['SAMPLE-7549'])
    expect(issuesFromResult(JSON.stringify([issue(), b])).map((t) => t.id)).toEqual(['SAMPLE-7548', 'SAMPLE-7549'])
  })

  it('prefers identifier over id and reads a state object', () => {
    const [t] = issuesFromResult(
      JSON.stringify({
        id: '63ed0000-0000-0000-0000-000000000000',
        identifier: 'SAMPLE-7548',
        title: 'Harbor',
        url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor',
        state: { name: 'In Progress', type: 'started' },
      }),
    )
    expect(t).toEqual({
      id: 'SAMPLE-7548',
      title: 'Harbor',
      description: null,
      url: 'https://linear.app/example-workspace/issue/SAMPLE-7548/harbor',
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
    expect(ticketsOf(reader).seen.map((t) => [t.id, t.statusType])).toEqual([['SAMPLE-7426', 'completed']])
  })

  it('the API shape, uuid in `id` beside the identifier, is recognized too', () => {
    const reader = codexReader()
    const script = `text(await tools.mcp__codex_apps__linear_save_issue({id:"${UUID}",state:"Done"}));`
    const { uuid: _u, ...rest } = fresh()
    feedAll(reader, [execCall('call_api', script), execOutput('call_api', [mcpResult({ ...rest, id: UUID, identifier: 'SAMPLE-7426' })])])
    expect(ticketsOf(reader)).toMatchObject({ created: [], seen: [{ id: 'SAMPLE-7426' }] })
  })

  it('a batch printed whole from Promise.allSettled is read element by element, each a creation', () => {
    const reader = codexReader()
    const script =
      'const r=await Promise.allSettled([tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"a"}),' +
      'tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"b"})]);\ntext(r);'
    const second = fresh({ id: 'SAMPLE-7427', uuid: 'u-2427', url: 'https://linear.app/example-workspace/issue/SAMPLE-7427/x' })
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
    expect(ticketsOf(reader)).toMatchObject({ created: [{ id: 'SAMPLE-7426' }, { id: 'SAMPLE-7427' }], seen: [] })
  })

  it('a batch printed whole from Promise.all (an array of MCP results) is read element by element', () => {
    const reader = codexReader()
    const script =
      'text(await Promise.all([tools.mcp__codex_apps__linear_get_issue({id:"SAMPLE-7426"}),tools.mcp__codex_apps__linear_get_issue({id:"SAMPLE-7427"})]));'
    const second = fresh({ id: 'SAMPLE-7427', uuid: 'u-2427', url: 'https://linear.app/example-workspace/issue/SAMPLE-7427/x', status: 'Done', statusType: 'completed' })
    feedAll(reader, [execCall('call_all', script), execOutput('call_all', [[mcpResult(fresh()), mcpResult(second)]])])
    expect(ticketsOf(reader).created).toEqual([])
    expect(ticketsOf(reader).seen.map((t) => [t.id, t.statusType])).toEqual([
      ['SAMPLE-7426', 'started'],
      ['SAMPLE-7427', 'completed'],
    ])
  })

  it('a create tool named only in a regex or filter is no create call: a fresh issue a list returns is seen', () => {
    const shapes = [
      'const names=ALL_TOOLS.filter(x=>/linear_(list_issues|save_issue)/.test(x));\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"SAMPLE"}));',
      'const pick=Object.keys(tools).filter(k=>/linear.*(get_issue|save_issue)/.test(k));\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"SAMPLE"}));',
    ]
    for (const [i, script] of shapes.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_m${i}`, script), execOutput(`call_m${i}`, [mcpResult({ issues: [fresh({ createdAt: iso(5 * 60_000) })] })])])
      expect(ticketsOf(reader)).toMatchObject({ created: [], seen: [{ id: 'SAMPLE-7426' }] })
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
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"Fix the id: field, {id:1}",labels:[{id:"l1"}],project:{id:"p1"}}));',
      'text(await tools.mcp__codex_apps__linear_create_issue(args));',
    ]
    for (const [i, script] of scripts.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_c${i}`, script), execOutput(`call_c${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id)).toEqual(['SAMPLE-7426'])
    }
  })

  it('a value named id is no id key: save_issue({parentId: id, title}) is a create', () => {
    const scripts = [
      'const id=parent.id;text(await tools.mcp__codex_apps__linear_save_issue({parentId: id, title: t}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",parentId:id}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",field:"id"}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",parentId:flag ? id : null}));',
    ]
    for (const [i, script] of scripts.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_v${i}`, script), execOutput(`call_v${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id), script).toEqual(['SAMPLE-7426'])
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
      'text(await tools.mcp__codex_apps__linear_save_issue({\n  team: "SAMPLE", // Chad\'s team\n  title: "Roadmap"\n}));',
      'text(await tools.mcp__codex_apps__linear_save_issue({ /* Chad\'s team */ team: "SAMPLE", title: "Roadmap" }));',
      // `//` inside a string is no comment.
      'text(await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"See https://linear.app/x"}));',
    ]
    for (const [i, script] of creates.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_cc${i}`, script), execOutput(`call_cc${i}`, [mcpResult(fresh())])])
      expect(ticketsOf(reader).created.map((t) => t.id), script).toEqual(['SAMPLE-7426'])
    }
    const notCreates = [
      // The apostrophe would otherwise hide the id key that follows it.
      "text(await tools.mcp__codex_apps__linear_save_issue({\n  // Chad's call\n  id: issueId, // the issue's id\n  state: \"Done\"\n}));",
      // A string's `//` must not hide the id key after it.
      'text(await tools.mcp__codex_apps__linear_save_issue({title:"https://x.y//z",id:issueId}));',
      // Calls commented out, beside a real read.
      '// tools.mcp__codex_apps__linear_create_issue(args)\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"SAMPLE"}));',
      '/* await tools.mcp__codex_apps__linear_save_issue({team:"SAMPLE",title:"x"}) */\ntext(await tools.mcp__codex_apps__linear_list_issues({team:"SAMPLE"}));',
    ]
    for (const [i, script] of notCreates.entries()) {
      const reader = codexReader()
      feedAll(reader, [execCall(`call_cn${i}`, script), execOutput(`call_cn${i}`, [mcpResult({ issues: [fresh()] })])])
      expect(ticketsOf(reader), script).toMatchObject({ created: [], seen: [{ id: 'SAMPLE-7426' }] })
    }
  })

  it('each find carries its result line time and when Linear created it (else the line time)', () => {
    const reader = claudeReader()
    const { createdAt: _c, ...undated } = issue({ id: 'SAMPLE-7549', url: 'https://linear.app/example-workspace/issue/SAMPLE-7549/x' })
    feedAll(reader, [
      claudeCall('toolu_c', 'mcp__linear__save_issue', { team: 'Example Team', title: 'x' }, iso(10_000)),
      claudeResult('toolu_c', textBlocks(issue()), iso(9_000)),
      claudeCall('toolu_g', 'mcp__linear__get_issue', { id: 'SAMPLE-7549' }, iso(5_000)),
      claudeResult('toolu_g', textBlocks(undated), iso(4_000)),
      claudeCall('toolu_n', 'mcp__linear__get_issue', { id: 'SAMPLE-7549' }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_n', content: textBlocks(undated) }] } }),
    ])
    const { created, seen } = reader.finds()
    expect(created.map((f) => [f.ticket.id, f.at, f.createdAt])).toEqual([['SAMPLE-7548', NOW - 9_000, Date.parse('2026-11-10T10:00:00.000Z')]])
    expect(seen.map((f) => [f.ticket.id, f.at, f.createdAt])).toEqual([
      ['SAMPLE-7549', NOW - 4_000, NOW - 4_000],
      ['SAMPLE-7549', null, null],
    ])
  })
})
