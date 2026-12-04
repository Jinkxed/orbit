/**
 * RemoteTrigger calls and results as a Claude transcript records them, in the shapes Claude Code wrote on 2026-12-03
 * (`HTTP 200`, a newline, then the API's JSON), with made-up ids, names and times. Each trigger carries the fields a
 * real one does that Orbit must not keep (its prompt, its connectors, a failure text).
 */

export const TRIGGER_ID = 'trig_01AAAAAAAAAAAAAAAAAAAAAA'
export const RUN_ID = 'cse_01BBBBBBBBBBBBBBBBBBBBBB'
export const RUN_URL = 'https://claude.ai/code/session_01BBBBBBBBBBBBBBBBBBBBBB'

export const trigger = (over: Record<string, unknown> = {}) => ({
  id: TRIGGER_ID,
  name: 'Nightly dependency audit',
  cron_expression: '0 9 * * 1-5',
  enabled: true,
  ended_reason: '',
  suspension_reason: '',
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  derived_state: { files: [], folders: [], folders_state: 'FOLDERS_STATE_NONE', model: '', prompt: 'PROMPT TEXT NEVER KEPT' },
  mcp_connections: [{ name: 'Linear', url: 'https://mcp.linear.app/mcp', connector_uuid: 'conn-0000' }],
  last_run: {
    status: 'ROUTINE_RUN_STATUS_SUCCEEDED',
    fired_at: '2026-12-02T09:00:00.000Z',
    finished_at: '2026-12-02T09:04:00.000Z',
    failure_reason: 'FAILURE TEXT NEVER KEPT',
    session_id: RUN_ID,
  },
  ...over,
})

export const run = (over: Record<string, unknown> = {}) => ({
  id: RUN_ID,
  title: 'Nightly dependency audit',
  status: 'active',
  worker_status: 'idle',
  created_at: '2026-12-02T09:00:01.000Z',
  last_event_at: '2026-12-02T09:04:00.000Z',
  url: RUN_URL,
  ...over,
})

export const http = (body: unknown, status = 200) => `HTTP ${status}\n${JSON.stringify(body)}`

export const listBody = (items: unknown[], hasMore = false) => ({ data: items, has_more: hasMore })
export const listRunsBody = (runs: unknown[], triggerId: string | null = TRIGGER_ID) => ({
  ...(triggerId ? { trigger_id: triggerId } : {}),
  data: runs,
  next_cursor: null,
  note: 'Runs are cloud sessions.',
})

/** A RemoteTrigger call line. */
export const triggerCall = (useId: string, input: Record<string, unknown>, at: string, sessionId?: string) =>
  JSON.stringify({
    type: 'assistant',
    ...(sessionId ? { sessionId } : {}),
    timestamp: at,
    message: { content: [{ type: 'tool_use', id: useId, name: 'RemoteTrigger', input }] },
  })

/** Its result line: the text as the tool returned it, and the parsed copy Claude Code keeps beside it. */
export const triggerResult = (useId: string, text: string, at: string | null, sessionId?: string) =>
  JSON.stringify({
    type: 'user',
    ...(sessionId ? { sessionId } : {}),
    ...(at ? { timestamp: at } : {}),
    message: { content: [{ type: 'tool_result', tool_use_id: useId, content: text }] },
    toolUseResult: { status: 200, json: text.slice(text.indexOf('\n') + 1) },
  })
