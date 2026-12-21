// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { readSlack, slackPage, slackScreen } from '../../src/main/managedSlack'
import { parseOutput } from '../../src/main/housekeeping/prompts'

const check = { channelId: 'C0123456789', match: 'Release requests' }
const ts = '1700000000.000100'
const at = 1700000010000
const previous = { through: at - 1000, seen: [] }
const signal = new AbortController().signal
const verify = vi.fn()

it('reads replies and file posts only from the selected channel, preserving cursors', () => {
  const results = '# Search Results\n## Messages (1 results)\n### Result 1 of 1\nChannel: #demo (ID: C0123456789)\nMessage_ts: ' + ts + '\nText: \n> Follow-up\n\n---\n'
  const body = { results, pagination_info: 'For the next page of results use cursor `abc`' }
  expect(slackPage({ content: [{ type: 'text', text: JSON.stringify(body) }] }, check.channelId, true))
    .toEqual({ data: [{ ts, text: 'Follow-up' }], nextCursor: 'abc' })
  expect(() => slackPage({ structuredContent: body }, 'C0987654321', true)).toThrow()
  expect(() => slackPage({ structuredContent: { ...body, pagination_info: 'partial' } }, check.channelId, true)).toThrow()
  const history = { messages: 'Channel: #demo (C0123456789)\n\n=== Message from Example === \nMessage TS: ' + ts + '\nFiles: checklist.xlsx',
    pagination_info: 'There are no more messages available.' }
  expect(slackPage({ structuredContent: history }, check.channelId, false))
    .toEqual({ data: [{ ts, text: 'Files: checklist.xlsx' }], nextCursor: null })
  expect(() => slackPage({ structuredContent: { ...history, messages: history.messages.replace('Message TS:', 'missing') } }, check.channelId, false)).toThrow()
})

function setup() {
  const run = vi.fn().mockResolvedValue({ value: { match: false } })
  const hk = { run }
  const limited = vi.fn((f: () => Promise<unknown>) => f())
  const fetch = vi.fn<() => Promise<Array<{ ts: string; text: string }>>>().mockResolvedValue([])
  const screen = slackScreen({ housekeeper: () => hk, limited } as unknown as Parameters<typeof slackScreen>[0], fetch)
  return { screen, fetch, run, limited }
}

it('uses zero model calls for empty and repeated reads, screening only late arrivals in the overlap', async () => {
  const { screen, fetch, run, limited } = setup()
  const first = await screen(check, previous, at, signal, verify)
  expect(first.outcome).toBe('quiet')
  expect(limited).not.toHaveBeenCalled()
  fetch.mockResolvedValue([{ ts, text: 'Thanks! https://example.org/private' }])
  const second = await screen(check, first.cursor, at + 1800000, signal, verify)
  expect(second.outcome).toBe('filtered')
  expect(run).toHaveBeenCalledWith('screen_slack', JSON.stringify({ rule: check.match, messages: ['Thanks! [link]'] }), expect.any(Function))
  expect((await screen(check, second.cursor, at + 3600000, signal, verify)).outcome).toBe('quiet')
  expect(limited).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(1)
})

it('hands off timestamps only, handles oversized and file-only batches, and surfaces failures without raw data', async () => {
  const { screen, fetch, run } = setup()
  run.mockResolvedValue({ value: { match: true } })
  for (const text of ['Request a release', 'Files: form.pdf', 'x'.repeat(3001)]) {
    fetch.mockResolvedValue([{ ts, text }])
    const result = await screen(check, previous, at, signal, verify)
    expect(result).toEqual({ ids: [ts], outcome: 'match', cursor: { through: at, seen: [ts] } })
  }
  expect(run).toHaveBeenCalledTimes(1)
  fetch.mockRejectedValue(new Error('private'))
  await expect(screen(check, previous, at, signal, verify)).rejects.toThrow('Could not read Slack')
  expect(() => parseOutput('screen_slack', '{"match":"private"}')).toThrow()
  expect(() => parseOutput('screen_slack', '{"match":false,"extra":true}')).toThrow()
})

it('checks public visibility before history, with only two read calls and no turn on an idle slot', async () => {
  const calls: string[] = []
  let visible = true
  const rpc = async (method: string, params: unknown) => {
    calls.push(method)
    if (method === 'config/read') return {}
    if (method === 'thread/start') return { thread: { id: 'fixture' } }
    if (method === 'mcpServerStatus/list') return { data: [{ name: 'codex_apps', tools: {
      'slack.slack_search_public': {}, 'slack.slack_read_channel': {},
    } }] }
    const { tool } = params as { tool: string }
    calls.push(tool)
    if (tool === 'slack.slack_search_public') return { structuredContent: {
      results: visible ? '# Search Results\n## Messages (1 results)\n### Result 1 of 1\nChannel: #demo (ID: C0123456789)\nMessage_ts: ' + ts + '\nText: \n> Old'
        : '# Search Results\nNo results found.\n',
      pagination_info: 'End of results - No more pages available.',
    } }
    return { structuredContent: { messages: 'Channel: #demo (C0123456789)\n', pagination_info: 'There are no more messages available.' } }
  }
  expect(await readSlack(rpc, '/demo', check.channelId, at, at + 60000, signal, verify)).toEqual([])
  expect(calls).toEqual(['config/read', 'thread/start', 'mcpServerStatus/list', 'mcpServer/tool/call',
    'slack.slack_search_public', 'mcpServer/tool/call', 'slack.slack_read_channel'])
  visible = false
  calls.length = 0
  await expect(readSlack(rpc, '/demo', check.channelId, at, at + 60000, signal, verify)).rejects.toThrow()
  expect(calls).not.toContain('slack.slack_read_channel')
})

it('covers all candidates across large batches without skipping or repeating a timestamp', async () => {
  const { fetch, screen } = setup()
  const rows = Array.from({ length: 21 }, (_, i) => ({ ts: String(1700000000 + i) + '.000100', text: 'Files: test.pdf' }))
  fetch.mockResolvedValue([...rows].reverse())
  const first = await screen(check, previous, at + 7200000, signal, verify)
  expect(first.ids).toHaveLength(20)
  expect(first.cursor.through).toBeLessThan(Number(rows[20]!.ts) * 1000)
  const second = await screen(check, first.cursor, at + 7300000, signal, verify)
  expect([...first.ids, ...second.ids]).toEqual(rows.map(r => r.ts))
})

it('does no reads with housekeeping off and releases an aborted queue wait', async () => {
  const { fetch } = setup()
  const limited = vi.fn(() => new Promise<never>(() => {}))
  const hk = {}
  let enabled = false
  const screen = slackScreen({ housekeeper: () => enabled ? hk : null, limited } as unknown as Parameters<typeof slackScreen>[0], fetch)
  await expect(screen(check, previous, at, signal, verify)).rejects.toThrow(/housekeeping/)
  expect(fetch).not.toHaveBeenCalled()
  enabled = true
  fetch.mockResolvedValue([{ ts, text: 'Review' }])
  const stop = new AbortController()
  const result = screen(check, previous, at, stop.signal, verify)
  await vi.waitFor(() => expect(limited).toHaveBeenCalledOnce())
  stop.abort()
  await expect(result).rejects.toThrow()
})
