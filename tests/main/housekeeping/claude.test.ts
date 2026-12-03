import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeHousekeeper, ISOLATED_SETTINGS, claudeArgs, parseMcpList, removeFolderTree } from '../../../src/main/housekeeping/claude'
import { CONNECTOR_FAMILIES, WRITE_VERBS, connectorPermissions } from '../../../src/main/housekeeping/connectors'
import { HOUSEKEEPING_TIMEOUT_MS, KILL_GRACE_MS } from '../../../src/main/housekeeping/types'
import { FakeClaudeOneShot, claudeResult } from './fakes'

interface Spawned {
  bin: string
  args: string[]
  cwd: string
  cwdWasEmpty: boolean
  child: FakeClaudeOneShot
}

const SERVERS = ['claude_ai_Slack', 'claude_ai_Linear', 'claude_ai_Notion', 'granola', 'claude_ai_Section_Google_Workspace']

function setup(child: () => FakeClaudeOneShot, servers: string[] = SERVERS) {
  const spawned: Spawned[] = []
  const listServers = vi.fn(async () => servers)
  const hk = new ClaudeHousekeeper({
    bin: async () => '/fake/claude',
    listServers,
    spawn: (bin, args, opts) => {
      const c = child()
      spawned.push({ bin, args, cwd: opts.cwd, cwdWasEmpty: readdirSync(opts.cwd).length === 0, child: c })
      return c
    },
  })
  return { hk, spawned, listServers }
}

/** The values that follow a flag, up to the next flag. */
function flagValues(args: string[], flag: string): string[] {
  const i = args.indexOf(flag)
  if (i === -1) return []
  const out: string[] = []
  for (let j = i + 1; j < args.length && !args[j]!.startsWith('--'); j++) out.push(args[j]!)
  return out
}

/** Claude Code's permission-rule glob: `*` matches any run of characters; `mcp__server` covers the whole server. */
function ruleMatches(rule: string, tool: string): boolean {
  if (!rule.includes('*') && rule.startsWith('mcp__') && rule.split('__').length === 2) return tool.startsWith(`${rule}__`)
  return new RegExp(`^${rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(tool)
}
const reachable = (args: string[], tool: string) =>
  flagValues(args, '--allowedTools').some((r) => ruleMatches(r, tool)) &&
  !flagValues(args, '--disallowedTools').some((r) => ruleMatches(r, tool))

interface ToolCall {
  name: string
  /** `ok` (default) answers the call, `error` answers it with `is_error: true`, `none` leaves it unanswered. */
  result?: 'ok' | 'error' | 'none'
  /** A good answer's content (default `{"identifier":"INT-1"}`): a string, or text blocks. */
  content?: unknown
}

/**
 * What `claude -p --output-format stream-json --verbose` prints, one JSON object per line, as recorded from the CLI
 * on 2026-12-02: an init line, then per tool call an assistant line with a `tool_use` block and a user line with its
 * `tool_result` (a denied or failed call carries `is_error: true`; a good one omits it), then the StructuredOutput call
 * and the final `result` line, which carries `structured_output` as the json output does.
 */
function ticketStream(structured: unknown, calls: ToolCall[], extra: Record<string, unknown> = {}): string {
  const lines: unknown[] = [{ type: 'system', subtype: 'init', session_id: 's1', tools: ['ToolSearch', 'StructuredOutput'] }]
  const call = (id: string, name: string, input: unknown, result: ToolCall['result'] = 'ok', ok: unknown = '{"identifier":"INT-1"}') => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] }, parent_tool_use_id: null })
    if (result === 'none') return
    const content = result === 'error' ? 'Error: Entity not found: Issue' : ok
    const block = { tool_use_id: id, type: 'tool_result', content, ...(result === 'error' ? { is_error: true } : {}) }
    lines.push({ type: 'user', message: { role: 'user', content: [block] }, parent_tool_use_id: null })
  }
  calls.forEach((c, i) => call(`toolu_${i}`, c.name, { id: 'INT-1' }, c.result, c.content))
  call('toolu_answer', 'StructuredOutput', structured)
  lines.push({ type: 'rate_limit_event', rate_limit_info: {} })
  lines.push({ ...JSON.parse(claudeResult(structured, { num_turns: calls.length + 2, stop_reason: 'tool_use' })), ...extra })
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

afterEach(() => vi.useRealTimers())

describe('ClaudeHousekeeper', () => {
  it('claude housekeeper parses the JSON result into the task shape', async () => {
    const { hk, spawned } = setup(
      () => new FakeClaudeOneShot({ stdout: claudeResult({ title: 'Check RFP answers against vendor workbook' }) }),
    )
    const res = await hk.run<{ title: string }>('title', 'Check the RFP answers against the vendor workbook')
    expect(res.value).toEqual({ title: 'Check RFP answers against vendor workbook' })
    expect(res.backend).toBe('claude')
    expect(res.model).toBe('claude-haiku-5-5')
    expect(res.ms).toBeGreaterThanOrEqual(0)

    const { args, bin, child } = spawned[0]!
    expect(bin).toBe('/fake/claude')
    // The prompt goes on stdin: the variadic tool flags would swallow a positional prompt.
    expect(child.prompt).toContain('Check the RFP answers against the vendor workbook')
    expect(args).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--no-session-persistence']))
    expect(flagValues(args, '--model')).toEqual(['claude-haiku-5-5'])
    expect(flagValues(args, '--permission-prompts')).toEqual(['none'])
    // --permission-prompts none alone lets writes through under a user default of `auto` (probed): dontAsk denies.
    expect(flagValues(args, '--permission-mode')).toEqual(['dontAsk'])
    expect(JSON.parse(flagValues(args, '--json-schema')[0]!)).toMatchObject({ required: ['title'] })
  })

  it('runs every call in a fresh empty temp folder and removes it afterwards', async () => {
    const { hk, spawned } = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ title: 'T' }) }))
    await hk.run('title', 'a')
    await hk.run('title', 'b')
    const [a, b] = spawned
    expect(a!.cwd.startsWith(tmpdir())).toBe(true)
    expect(a!.cwd).not.toBe(b!.cwd)
    expect(a!.cwdWasEmpty && b!.cwdWasEmpty).toBe(true)
    expect(existsSync(a!.cwd) || existsSync(b!.cwd)).toBe(false)
  })

  it("removes the project folder Claude made for each call's scratch folder", async () => {
    const projects = mkdtempSync(join(tmpdir(), 'orbit-test-projects-'))
    try {
      const made: string[] = []
      const hk = new ClaudeHousekeeper({
        bin: async () => '/fake/claude',
        projectsDir: projects,
        spawn: (_bin, _args, opts) => {
          // What the CLI does in a folder it has not seen: a project folder with an empty memory folder.
          const dir = join(projects, realpathSync(opts.cwd).replace(/[^A-Za-z0-9]/g, '-'))
          mkdirSync(join(dir, 'memory'), { recursive: true })
          made.push(dir)
          return new FakeClaudeOneShot({ stdout: claudeResult({ title: 'T' }) })
        },
      })
      await hk.run('title', 'a')
      expect(made).toHaveLength(1)
      await vi.waitFor(() => expect(existsSync(made[0]!)).toBe(false))
    } finally {
      rmSync(projects, { recursive: true, force: true })
    }
  })

  it('every call disables hooks and the shell and file tools', () => {
    for (const task of ['title', 'update', 'decision', 'lookup', 'tickets'] as const) {
      const args = claudeArgs(task, SERVERS)
      expect(JSON.parse(flagValues(args, '--settings')[0]!), task).toEqual({ disableAllHooks: true })
      expect(flagValues(args, '--settings')[0]).toBe(ISOLATED_SETTINGS)
      expect(flagValues(args, '--disallowedTools'), task).toEqual(
        expect.arrayContaining(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']),
      )
      expect(args.at(-1)?.startsWith('--'), `${task}: a flag value must end the list`).toBe(false)
    }
  })

  it('title, update and decision load no settings, no MCP servers and no tools', async () => {
    const { hk, spawned, listServers } = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ status: 'none', text: null }) }))
    await hk.run('decision', 'a turn with no decision')
    const { args } = spawned[0]!
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--strict-mcp-config')
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args).not.toContain('--allowedTools')
    expect(listServers).not.toHaveBeenCalled()
  })

  it('lookup on the claude backend passes only read-only allowedTools and disallows write tools', async () => {
    const { hk, spawned } = setup(
      () => new FakeClaudeOneShot({ stdout: claudeResult({ text: 'Due Friday', evidence: [{ label: 'Slack', url: 'https://sectionai.slack.com/archives/C1/p1' }] }) }),
    )
    const res = await hk.run<{ text: string | null }>('lookup', 'When is the vendor workbook due?')
    expect(res.value).toEqual({ text: 'Due Friday', evidence: [{ label: 'Slack', url: 'https://sectionai.slack.com/archives/C1/p1' }] })

    const { args } = spawned[0]!
    // User settings only: claude.ai connectors need them; project and local allow rules never load.
    expect(flagValues(args, '--setting-sources')).toEqual(['user'])
    // ToolSearch only: no Read, Glob, Grep, WebFetch, WebSearch or Bash.
    expect(flagValues(args, '--tools')).toEqual(['ToolSearch'])
    expect(args).not.toContain('--strict-mcp-config')

    const allowed = flagValues(args, '--allowedTools')
    expect(allowed.length).toBeGreaterThan(0)
    // Exact tool names, never a pattern.
    for (const rule of allowed) expect(rule).toMatch(/^mcp__(claude_ai_Slack|claude_ai_Linear|granola|claude_ai_Section_Google_Workspace)__[a-z_]+$/)

    for (const read of [
      'mcp__claude_ai_Slack__slack_search_public',
      'mcp__claude_ai_Slack__slack_read_channel',
      'mcp__claude_ai_Linear__list_issues',
      'mcp__claude_ai_Linear__get_issue',
      'mcp__granola__search_meetings',
      'mcp__claude_ai_Section_Google_Workspace__search_gmail_messages',
    ]) {
      expect(reachable(args, read), read).toBe(true)
    }
    for (const write of [
      'mcp__claude_ai_Slack__slack_send_message',
      'mcp__claude_ai_Slack__slack_schedule_message',
      'mcp__claude_ai_Slack__slack_create_canvas',
      'mcp__claude_ai_Linear__save_issue',
      'mcp__claude_ai_Linear__delete_comment',
      'mcp__claude_ai_Linear__create_attachment',
      'mcp__claude_ai_Section_Google_Workspace__create_doc',
      'mcp__claude_ai_Section_Google_Workspace__send_gmail_message',
      'mcp__claude_ai_Section_Google_Workspace__draft_gmail_message',
      'mcp__granola__update_summary',
      'mcp__claude_ai_Notion__notion-search',
      'Bash',
      'Write',
      'Read',
      'WebFetch',
    ]) {
      expect(reachable(args, write), write).toBe(false)
    }
    // Writes stay denied even if a user-level allow rule names them; other servers are denied whole.
    const denied = flagValues(args, '--disallowedTools')
    expect(denied).toContain('mcp__claude_ai_Notion')
    expect(denied.some((r) => ruleMatches(r, 'mcp__claude_ai_Slack__slack_send_message'))).toBe(true)
    expect(denied.some((r) => ruleMatches(r, 'mcp__claude_ai_Linear__save_issue'))).toBe(true)
  })

  it('claude args for tickets allow only Linear get_issue and list_issues', async () => {
    const tickets = [{ id: 'INT-1', status: 'Done', statusType: 'completed' }]
    const stdout = ticketStream({ tickets }, [{ name: 'mcp__claude_ai_Linear__get_issue' }])
    const { hk, spawned, listServers } = setup(() => new FakeClaudeOneShot({ stdout }))
    const res = await hk.run<{ tickets: typeof tickets }>('tickets', 'INT-1')
    expect(res.value).toEqual({ tickets })
    expect(listServers).toHaveBeenCalledTimes(1)

    const { args } = spawned[0]!
    // The event stream is the evidence a Linear read ran; -p needs --verbose to print it.
    expect(flagValues(args, '--output-format')).toEqual(['stream-json'])
    expect(args).toContain('--verbose')
    expect(flagValues(args, '--setting-sources')).toEqual(['user'])
    expect(flagValues(args, '--tools')).toEqual(['ToolSearch'])
    expect(flagValues(args, '--allowedTools')).toEqual(['mcp__claude_ai_Linear__get_issue', 'mcp__claude_ai_Linear__list_issues'])
    for (const read of ['mcp__claude_ai_Linear__get_issue', 'mcp__claude_ai_Linear__list_issues']) expect(reachable(args, read), read).toBe(true)
    for (const other of [
      'mcp__claude_ai_Linear__list_teams',
      'mcp__claude_ai_Linear__list_comments',
      'mcp__claude_ai_Linear__save_issue',
      'mcp__claude_ai_Slack__slack_search_public',
      'mcp__granola__search_meetings',
      'mcp__claude_ai_Section_Google_Workspace__search_gmail_messages',
      'mcp__claude_ai_Notion__notion-search',
      'Bash',
      'Read',
    ]) {
      expect(reachable(args, other), other).toBe(false)
    }
    // A user-level allow rule cannot reopen another Linear read tool or another connector.
    const denied = flagValues(args, '--disallowedTools')
    expect(denied).toEqual(expect.arrayContaining(['mcp__claude_ai_Slack', 'mcp__granola', 'mcp__claude_ai_Notion', 'mcp__claude_ai_Section_Google_Workspace']))
    expect(denied).toContain('mcp__claude_ai_Linear__list_teams')
    expect(denied.some((r) => ruleMatches(r, 'mcp__claude_ai_Linear__save_issue'))).toBe(true)
    expect(denied.some((r) => ruleMatches(r, 'mcp__claude_ai_Linear__get_issue'))).toBe(false)
  })

  it('a ticket lookup is accepted only when a Linear get_issue or list_issues call returned without error', async () => {
    const tickets = [{ id: 'INT-1', status: 'Done', statusType: 'completed' }]
    const accepted: Record<string, ToolCall[]> = {
      'get_issue returned': [{ name: 'ToolSearch' }, { name: 'mcp__claude_ai_Linear__get_issue' }],
      'list_issues returned': [{ name: 'mcp__claude_ai_Linear__list_issues' }],
      'a linear_-prefixed server tool returned': [{ name: 'mcp__linear__linear_get_issue' }],
      'one of two reads failed, the other returned': [
        { name: 'mcp__claude_ai_Linear__get_issue', result: 'error' },
        { name: 'mcp__claude_ai_Linear__get_issue' },
      ],
    }
    for (const [label, calls] of Object.entries(accepted)) {
      const { hk } = setup(() => new FakeClaudeOneShot({ stdout: ticketStream({ tickets }, calls) }))
      expect((await hk.run<{ tickets: typeof tickets }>('tickets', 'INT-1')).value, label).toEqual({ tickets })
    }

    const rejected: Record<string, ToolCall[]> = {
      // The old turn heuristic took this one: ToolSearch plus the answer reports 3 turns (measured with the CLI).
      'ToolSearch only': [{ name: 'ToolSearch' }],
      'no tool call': [],
      'the Linear call errored': [{ name: 'ToolSearch' }, { name: 'mcp__claude_ai_Linear__get_issue', result: 'error' }],
      'the Linear call was never answered': [{ name: 'mcp__claude_ai_Linear__get_issue', result: 'none' }],
      'another Linear tool': [{ name: 'mcp__claude_ai_Linear__list_teams' }],
      'a lookalike name': [{ name: 'mcp__claude_ai_Linear__get_issue_status' }],
    }
    for (const [label, calls] of Object.entries(rejected)) {
      const { hk } = setup(() => new FakeClaudeOneShot({ stdout: ticketStream({ tickets }, calls) }))
      await expect(hk.run('tickets', 'INT-1'), label).rejects.toThrow(/housekeeping tickets: no Linear lookup ran/)
    }
    // A tool_result for an id no Linear read used does not count.
    const stray = ticketStream({ tickets }, [{ name: 'mcp__claude_ai_Linear__get_issue' }]).replace('"tool_use_id":"toolu_0"', '"tool_use_id":"toolu_x"')
    expect(stray).toContain('"tool_use_id":"toolu_x"')
    const strayRun = setup(() => new FakeClaudeOneShot({ stdout: stray }))
    await expect(strayRun.hk.run('tickets', 'INT-1')).rejects.toThrow(/no Linear lookup ran/)
    // The json-format result alone carries no tool calls.
    const jsonOnly = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ tickets }, { num_turns: 5 }) }))
    await expect(jsonOnly.hk.run('tickets', 'INT-1')).rejects.toThrow(/no Linear lookup ran/)
  })

  it('a ticket state stands only when a Linear read that returned showed its id', async () => {
    const tickets = [
      { id: 'INT-1', status: 'Done', statusType: 'completed' },
      { id: 'INT-2', status: 'In Progress', statusType: 'started' },
      { id: 'INT-24', status: 'Todo', statusType: 'unstarted' },
    ]
    // INT-1's read returned (as text blocks); INT-2's was denied; INT-24 appears only inside INT-2426.
    const calls: ToolCall[] = [
      { name: 'mcp__claude_ai_Linear__get_issue', content: [{ type: 'text', text: '{"identifier":"INT-1","parent":"INT-2426"}' }] },
      { name: 'mcp__claude_ai_Linear__get_issue', result: 'error' },
    ]
    const { hk } = setup(() => new FakeClaudeOneShot({ stdout: ticketStream({ tickets }, calls) }))
    expect((await hk.run<{ tickets: typeof tickets }>('tickets', 'INT-1\nINT-2\nINT-24')).value).toEqual({ tickets: [tickets[0]] })

    // A list_issues answer vouches for every ticket it lists, in a plain-string result too.
    const listed = [{ name: 'mcp__claude_ai_Linear__list_issues', content: '{"issues":[{"identifier":"INT-1"},{"identifier":"INT-2"}]}' }]
    const both = setup(() => new FakeClaudeOneShot({ stdout: ticketStream({ tickets }, listed) }))
    expect((await both.hk.run<{ tickets: typeof tickets }>('tickets', 'INT-1\nINT-2')).value).toEqual({ tickets: tickets.slice(0, 2) })

    // A read that returned but showed none of them leaves nothing to apply.
    const empty = setup(() => new FakeClaudeOneShot({ stdout: ticketStream({ tickets }, [{ name: 'mcp__claude_ai_Linear__get_issue', content: 'No issue found' }]) }))
    expect((await empty.hk.run<{ tickets: typeof tickets }>('tickets', 'INT-1')).value).toEqual({ tickets: [] })
  })

  it('a ticket stream with no result line or an error result rejects', async () => {
    const tickets: unknown[] = []
    const calls = [{ name: 'mcp__claude_ai_Linear__get_issue' }]
    const noResult = ticketStream({ tickets }, calls).split('\n').filter((l) => !l.includes('"type":"result"')).join('\n')
    const a = setup(() => new FakeClaudeOneShot({ stdout: noResult }))
    await expect(a.hk.run('tickets', 'INT-1')).rejects.toThrow(/housekeeping tickets: claude printed no JSON result/)

    const failed = ticketStream({ tickets }, calls, { is_error: true, result: 'Rate limited' })
    const b = setup(() => new FakeClaudeOneShot({ stdout: failed }))
    await expect(b.hk.run('tickets', 'INT-1')).rejects.toThrow(/housekeeping tickets: claude failed: Rate limited/)
  })

  it('tasks other than tickets keep the json output and need no tool evidence', async () => {
    for (const task of ['title', 'update', 'decision', 'lookup'] as const) {
      const args = claudeArgs(task, SERVERS)
      expect(flagValues(args, '--output-format'), task).toEqual(['json'])
      expect(args, task).not.toContain('--verbose')
    }
    const title = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ title: 'Check RFP answers' }, { num_turns: 1 }) }))
    expect((await title.hk.run('title', 'x')).value).toEqual({ title: 'Check RFP answers' })
  })

  it('lists connector servers once per housekeeper', async () => {
    const out = claudeResult({ text: null, evidence: [] })
    const { hk, listServers } = setup(() => new FakeClaudeOneShot({ stdout: out }))
    await hk.run('lookup', 'q1')
    await hk.run('lookup', 'q2')
    expect(listServers).toHaveBeenCalledTimes(1)
  })

  it('looks up the claude binary once per housekeeper, and again after a failed lookup', async () => {
    let fail = true
    const bin = vi.fn(async () => (fail ? Promise.reject(new Error('claude not found on PATH')) : '/fake/claude'))
    const spawned: string[] = []
    const hk = new ClaudeHousekeeper({
      bin,
      spawn: (b) => (spawned.push(b), new FakeClaudeOneShot({ stdout: claudeResult({ title: 'A title' }) })),
    })
    await expect(hk.run('title', 'x')).rejects.toThrow('claude not found on PATH')
    expect(spawned).toEqual([])
    fail = false
    await hk.run('title', 'y')
    await hk.run('title', 'z')
    expect(bin).toHaveBeenCalledTimes(2)
    expect(spawned).toEqual(['/fake/claude', '/fake/claude'])
  })

  it('looks the binary up again after a call that failed: a reinstalled CLI may have moved', async () => {
    const paths = ['/old/claude', '/new/claude']
    const bin = vi.fn(async () => paths.shift()!)
    const spawned: string[] = []
    const hk = new ClaudeHousekeeper({
      bin,
      spawn: (b) => {
        spawned.push(b)
        return b === '/old/claude'
          ? new FakeClaudeOneShot({ stdout: 'not json' })
          : new FakeClaudeOneShot({ stdout: claudeResult({ title: 'A title' }) })
      },
    })
    await expect(hk.run('title', 'x')).rejects.toThrow()
    await hk.run('title', 'y')
    expect(bin).toHaveBeenCalledTimes(2)
    expect(spawned).toEqual(['/old/claude', '/new/claude'])
  })

  it('malformed model output rejects with a clear error', async () => {
    const { hk } = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ name: 'not a title' }) }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: malformed model output/)

    const notJson = setup(() => new FakeClaudeOneShot({ stdout: 'Sure! Here is a title.' }))
    await expect(notJson.hk.run('title', 'x')).rejects.toThrow(/housekeeping title: claude printed no JSON result/)

    for (const stdout of ['null', '42', '"text"', '[1,2]']) {
      const nonObject = setup(() => new FakeClaudeOneShot({ stdout }))
      await expect(nonObject.hk.run('title', 'x'), stdout).rejects.toThrow(/housekeeping title: claude printed no JSON result/)
    }

    const tooLong = setup(() => new FakeClaudeOneShot({ stdout: claudeResult({ title: 'x'.repeat(61) }) }))
    await expect(tooLong.hk.run('title', 'x')).rejects.toThrow(/malformed model output/)
  })

  it('an error result rejects with the CLI message', async () => {
    const out = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Rate limited' })
    const { hk } = setup(() => new FakeClaudeOneShot({ stdout: out }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/housekeeping title: claude failed: Rate limited/)
  })

  it('a non-zero exit rejects with the stderr tail', async () => {
    const { hk } = setup(() => new FakeClaudeOneShot({ code: 1, stderr: 'auth expired\n' }))
    await expect(hk.run('title', 'x')).rejects.toThrow(/exited with code 1[\s\S]*auth expired/)
  })

  it('timeout after 60s rejects and kills the child', async () => {
    vi.useFakeTimers()
    const { hk, spawned } = setup(() => new FakeClaudeOneShot({ hang: true }))
    const run = hk.run('title', 'x')
    const settled = expect(run).rejects.toThrow(/housekeeping title: timed out after 60s/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS - 1)
    expect(spawned[0]!.child.killed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await settled
    expect(spawned[0]!.child.killed).toBe(true)
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM'])
  })

  it('a child that ignores SIGTERM gets SIGKILL 2s later', async () => {
    vi.useFakeTimers()
    const { hk, spawned } = setup(() => new FakeClaudeOneShot({ hang: true, ignoreSigterm: true }))
    const settled = expect(hk.run('title', 'x')).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS)
    await settled
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS)
    expect(spawned[0]!.child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(spawned[0]!.child.killed).toBe(true)
  })

  it('the 60s budget includes the connector listing, and a late listing spawns nothing', async () => {
    vi.useFakeTimers()
    let finishListing!: (names: string[]) => void
    const spawn = vi.fn()
    const hk = new ClaudeHousekeeper({
      bin: async () => '/fake/claude',
      listServers: () => new Promise((r) => (finishListing = r)),
      spawn,
    })
    const settled = expect(hk.run('lookup', 'q')).rejects.toThrow(/housekeeping lookup: timed out after 60s/)
    await vi.advanceTimersByTimeAsync(HOUSEKEEPING_TIMEOUT_MS)
    await settled
    finishListing(['claude_ai_Slack'])
    await vi.advanceTimersByTimeAsync(0)
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe('connector allowlist', () => {
  it('parses connected servers from `claude mcp list` and normalizes them to tool-name form', () => {
    const text = [
      'Checking MCP server health…',
      '',
      'claude.ai Slack: https://mcp.slack.com/mcp - ✔ Connected',
      'claude.ai Zendesk: https://example.zendesk.com/mcp - ! Needs authentication',
      'plugin:legal:box: https://mcp.box.com (HTTP) - ✘ Failed to connect',
      'section-forge-dev: https://forge.example.com/mcp (HTTP) - ✔ Connected',
      'slack: npx -y @modelcontextprotocol/server-slack - ✔ Connected',
      'claude.ai relay.app: https://relay.test/mcp - ✘ Failed to connect: HTTP 502: Error POSTing to endpoint',
      'project-thing: node server.js - ⏸ Pending approval',
    ].join('\n')
    expect(parseMcpList(text)).toEqual([
      'claude_ai_Slack',
      'claude_ai_Zendesk',
      'plugin_legal_box',
      'section-forge-dev',
      'slack',
      'claude_ai_relay_app',
      'project-thing',
    ])
  })

  it('denies servers outside the allowed families whatever their status', () => {
    const listed = parseMcpList(
      ['claude.ai Zendesk: https://z.test/mcp - ! Needs authentication', 'claude.ai Asana (2): https://a.test/sse - ✘ Failed to connect'].join('\n'),
    )
    const args = claudeArgs('lookup', listed)
    expect(flagValues(args, '--disallowedTools')).toEqual(expect.arrayContaining(['mcp__claude_ai_Zendesk', 'mcp__claude_ai_Asana__2_']))
    expect(args).not.toContain('--allowedTools')
  })

  it('maps each ruled family to its servers and denies every other server', () => {
    const perms = connectorPermissions(['claude_ai_Google_Drive', 'google-workspace', 'claude_ai_Gmail', 'slack', 'section-forge-dev', 'claude_ai_Datadog'])
    expect(perms.denied).toEqual(expect.arrayContaining(['mcp__section-forge-dev', 'mcp__claude_ai_Datadog']))
    expect(perms.allowed).toContain('mcp__claude_ai_Google_Drive__search_files')
    expect(perms.allowed).toContain('mcp__google-workspace__search_gmail_messages')
    expect(perms.allowed).toContain('mcp__slack__slack_get_channel_history')
    expect(perms.allowed.some((t) => t.startsWith('mcp__section-forge-dev') || t.startsWith('mcp__claude_ai_Datadog'))).toBe(false)
    expect(perms.denied).toContain('mcp__claude_ai_Gmail__*send*')
    expect(connectorPermissions([])).toEqual({ allowed: [], denied: [] })
  })

  it('no curated read tool contains a write verb', () => {
    for (const family of CONNECTOR_FAMILIES) {
      for (const tool of family.readTools) {
        for (const verb of WRITE_VERBS) expect(tool.includes(verb), `${family.name} ${tool} contains ${verb}`).toBe(false)
      }
    }
    const required = ['send', 'create', 'update', 'delete', 'post', 'mark', 'archive', 'save', 'schedule', 'reply', 'share', 'trash', 'modify', 'draft', 'manage']
    required.push('merge', 'resolve', 'submit', 'set', 'copy', 'insert', 'import', 'run', 'add', 'remove', 'restore', 'retire', 'move', 'upload', 'sign_out', 'request', 'generate', 'give', 'apply', 'format', 'replace')
    expect([...WRITE_VERBS].sort()).toEqual(required.sort())
  })

  it('dispose stops a call in flight, removes its temp folder, and refuses later calls', async () => {
    const { hk, spawned } = setup(() => new FakeClaudeOneShot({ hang: true }))
    const run = hk.run('title', 'x')
    const settled = expect(run).rejects.toThrow()
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(existsSync(spawned[0]!.cwd)).toBe(true)
    hk.dispose()
    expect(spawned[0]!.child.signals[0]).toBe('SIGTERM')
    expect(existsSync(spawned[0]!.cwd)).toBe(false)
    await settled
    await expect(hk.run('title', 'y')).rejects.toThrow(/disposed/)
    expect(spawned).toHaveLength(1)
  })
})


describe('user MCP allow rules check', () => {
  it('reports mcp__ entries in permissions.allow, read-only, and nothing for a missing or malformed file', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { userMcpAllowRules } = await import('../../../src/main/housekeeping/claude')
    const dir = mkdtempSync(join(tmpdir(), 'orbit-settings-'))
    try {
      const file = join(dir, 'settings.json')
      const body = JSON.stringify({ permissions: { allow: ['Bash(ls:*)', 'mcp__claude_ai_Linear__save_issue', 'mcp__slack'] } })
      writeFileSync(file, body)
      expect(await userMcpAllowRules(file)).toEqual(['mcp__claude_ai_Linear__save_issue', 'mcp__slack'])
      expect(readFileSync(file, 'utf8')).toBe(body)
      writeFileSync(file, '{not json')
      expect(await userMcpAllowRules(file)).toEqual([])
      expect(await userMcpAllowRules(join(dir, 'missing.json'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads the settings in CLAUDE_CONFIG_DIR by default, the file the CLI's lookups load", async () => {
    const { userMcpAllowRules } = await import('../../../src/main/housekeeping/claude')
    const dir = mkdtempSync(join(tmpdir(), 'orbit-config-'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir)
    try {
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ permissions: { allow: ['mcp__granola'] } }))
      expect(await userMcpAllowRules()).toEqual(['mcp__granola'])
    } finally {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('removeFolderTree', () => {
  it('removes a tree of empty folders, deepest first', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-test-tree-'))
    mkdirSync(join(root, 'memory', 'deep'), { recursive: true })
    mkdirSync(join(root, 'other'))
    expect(await removeFolderTree(root)).toBe(true)
    expect(existsSync(root)).toBe(false)
  })

  it('keeps a folder holding a file, and the file, as a CLI writing one meanwhile would leave it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-test-tree-'))
    try {
      mkdirSync(join(root, 'memory'), { recursive: true })
      writeFileSync(join(root, 'memory', 'session.jsonl'), '{}\n')
      expect(await removeFolderTree(root)).toBe(false)
      expect(existsSync(join(root, 'memory', 'session.jsonl'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
