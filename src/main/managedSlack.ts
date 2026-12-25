import { isRecord } from '../shared/guards'
import type { SlackCheck } from '../shared/managedRuns'
import type { HousekeeperJobs } from './housekeeper-jobs'
import { openAppServer, startEphemeralThread, type Rpc } from './providers/codex/appServer'
import { codexBinPath } from './providers/codex/binary'
import { allPages } from './providers/codex/pages'
import { CODEX_APPS_SERVER, configuredMcpServers } from './sites/chatgptSites'
import { unlessAborted } from './timeout'
import { resultText } from './sites/mcp/types'

type Message = { ts: string; text: string }
export type SlackCursor = { through: number; seen: string[]; since?: number }
export type SlackScreen = (check: SlackCheck, previous: SlackCursor, at: number, signal: AbortSignal,
  verify: () => void) => Promise<{ cursor: SlackCursor; outcome: 'quiet' | 'filtered' | 'match'; ids: string[] }>

const invalid = () => new Error('Slack returned an incomplete channel check.')
const OVERLAP = 60 * 60_000

/** Slack's connector returns Markdown even for detailed reads. Fail closed on incomplete pages or a different channel. */
export function slackPage(result: unknown, channel: string, search: boolean) {
  if (!isRecord(result) || result.isError) throw invalid()
  const body: unknown = result.structuredContent ?? JSON.parse(resultText(result.content))
  if (!isRecord(body) || typeof body.pagination_info !== 'string') throw invalid()
  const page = body.pagination_info.trim()
  const nextCursor = /use cursor:?\s+`([^`]+)`$/.exec(page)?.[1] ?? null
  if (!nextCursor && !/^(There are no more messages available\.|End of results - No more pages available\.)$/.test(page)) throw invalid()
  const raw = search ? body.results : body.messages
  if (typeof raw !== 'string') throw invalid()
  const [header, ...blocks] = raw.split(search ? /^### Result \d+ of \d+\s*$/m : /^=== Message from .*?=== *$/m)
  if (search) {
    const count = /^## Messages \((\d+) results?\)$/m.exec(header!)?.[1]
    if (blocks.length ? Number(count) !== blocks.length : !header!.trimEnd().endsWith('\nNo results found.')) throw invalid()
  } else if (/^Channel: #[^\n]+ \((C[A-Z0-9]+)\)$/.exec(header!.trim())?.[1] !== channel) throw invalid()
  const data = blocks.map(block => {
    if (search && /^Channel: #[^\n]+ \(ID: (C[A-Z0-9]+)\)$/m.exec(block)?.[1] !== channel) throw invalid()
    const ts = (search ? /^Message_ts: (\d+\.\d+)$/m : /^Message TS: (\d+\.\d+)$/m).exec(block)?.[1]
    const text = block.split(search ? /^Text: *$/m : /^Message TS: \d+\.\d+$/m)[1]
    if (!ts || text === undefined) throw invalid()
    return { ts, text: text.replace(/\n---\s*$/, '').replace(/^> ?/gm, '').trim() }
  })
  return { data, nextCursor }
}

/** Only two read tools on an ephemeral app-server thread. No turn, shell, write or assistant-generated arguments. */
export async function readSlack(rpc: Rpc, cwd: string, channel: string, start: number, end: number, signal: AbortSignal, verify: () => void) {
  const servers = await configuredMcpServers(rpc)
  const threadId = await startEphemeralThread(rpc, cwd, Object.fromEntries(servers.map(name => [name, false])))
  const status = await rpc('mcpServerStatus/list', { threadId, serverName: CODEX_APPS_SERVER, detail: 'toolsAndAuthOnly' }) as {
    data: { name: string; tools?: Record<string, unknown> }[]
  }
  const tools = status.data.find(s => s.name === CODEX_APPS_SERVER)?.tools
  const after = String(Math.floor(start / 1000)), before = String(Math.ceil(end / 1000))
  const messages = new Map<string, Message>()
  const call = async (tool: string, args: Record<string, unknown>) => {
    verify()
    signal.throwIfAborted()
    if (!tools?.[tool]) throw invalid()
    const result = await rpc('mcpServer/tool/call', {
      threadId, server: CODEX_APPS_SERVER, tool, arguments: { ...args, response_format: 'detailed' },
    })
    return slackPage(result, channel, tool === 'slack.slack_search_public')
  }
  const query = { query: 'in:<#' + channel + '>', before, content_types: 'messages', sort: 'timestamp',
    sort_dir: 'desc', include_context: false, include_bots: true }
  // A C prefix alone does not establish public access. Prove it with a public result for this exact ID.
  // A quiet channel needs only the newest public timestamp. Never send that old message to the classifier.
  const latest = await call('slack.slack_search_public', { ...query, limit: 1 })
  if (!latest.data.length) throw invalid()
  // Channel history includes file-only posts. Search also catches new replies on old parents.
  for (const search of [true, false]) {
    const tool = search ? 'slack.slack_search_public' : 'slack.slack_read_channel'
    if (search && Number(latest.data[0]!.ts) * 1000 < start) continue
    const args = search ? { ...query, after, limit: 20 } : { channel_id: channel, oldest: after, latest: before, limit: 100 }
    const rows = await allPages<Message>('Slack', cursor => call(tool, { ...args, ...(cursor && { cursor }) }), signal)
    for (const row of rows) if (Number(row.ts) * 1000 >= start && Number(row.ts) * 1000 <= end) messages.set(row.ts, row)
  }
  return [...messages.values()]
}

async function fetchSlack(channel: string, start: number, end: number, signal: AbortSignal, verify: () => void) {
  const server = await openAppServer(codexBinPath(), signal, 'Orbit only reads the scheduled Slack channel')
  try {
    return await readSlack(server.rpc, server.cwd, channel, start, end, signal, verify)
  } finally {
    await server.close()
  }
}

export function slackScreen(jobs: Pick<HousekeeperJobs, 'housekeeper' | 'limited'>, fetch = fetchSlack): SlackScreen {
  return async (check, previous, at, signal, verify) => {
    signal.throwIfAborted()
    verify()
    if (!Number.isFinite(previous.through) || (previous.since !== undefined && !Number.isFinite(previous.since)) ||
      !Array.isArray(previous.seen) ||
      !previous.seen.every(ts => typeof ts === 'string' && /^\d+\.\d+$/.test(ts))) throw invalid()
    const hk = jobs.housekeeper()
    if (!hk) throw new Error('Turn on housekeeping to screen Slack messages.')
    const guard = () => {
      signal.throwIfAborted()
      verify()
      if (jobs.housekeeper() !== hk) throw new Error('Housekeeping changed during the Slack check.')
    }
    // Overlap catches late messages, but must not cross a project change.
    const start = Math.max(previous.through - OVERLAP, previous.since ?? 0)
    const rows = await fetch(check.channelId, start, at, signal, guard)
      .catch(() => { throw new Error('Could not read Slack. Check Codex access and the public channel ID. The channel needs a searchable message. The next check will retry.') })
    guard()
    const seen = new Set(previous.seen)
    // Oldest first. Keep the remainder eligible on the next check, even after an extended absence.
    const unseen = rows.filter(row => !seen.has(row.ts)).sort((a, b) => Number(a.ts) - Number(b.ts))
    const fresh = unseen.slice(0, 20)
    const through = Math.max(previous.through, unseen.length > fresh.length ? Number(fresh.at(-1)!.ts) * 1000 : at)
    for (const row of fresh) seen.add(row.ts)
    const cursor = { ...previous, through, seen: [...seen].filter(ts => Number(ts) * 1000 >= through - OVERLAP) }
    if (!fresh.length) return { cursor, outcome: 'quiet', ids: [] }
    // One bounded decision. A large burst, file-only post or truncation must never hide work.
    const ids = fresh.map(row => row.ts)
    const excerpts = fresh.map(row => row.text.replace(/https?:\/\/[^\s>|]+/gi, '[link]'))
    if (excerpts.some(s => !s || /^Files:/m.test(s)) || excerpts.join('\n').length > 3000 || fresh.length > 12)
      return { cursor, outcome: 'match', ids }
    const input = JSON.stringify({ rule: check.match, messages: excerpts })
    const match = await unlessAborted(jobs.limited(async () => {
      guard()
      const result = await hk.run<{ match: boolean }>('screen_slack', input, () => {
        guard()
        return input
      }).catch(() => { throw new Error('Slack screening failed. The next check will retry.') })
      guard()
      return result.value.match
    }), signal)
    return { cursor, outcome: match ? 'match' : 'filtered', ids }
  }
}
