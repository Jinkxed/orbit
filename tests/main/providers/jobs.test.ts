// @vitest-environment node
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readClaudeHistory } from '../../../src/main/providers/claude/history'
import { ACTIVITY_TAIL_BYTES, describeJobs, META_RETRY_MS, subagentsDir } from '../../../src/main/providers/claude/jobs'

/** A real-shaped session: a background shell and a background agent started, the agent's own transcript mid-work. */
const FIXTURE = join(__dirname, '../../fixtures/claude/background')
const SESSION = 'dddddddd-0000-4000-8000-000000000001'
const AGENT = 'a5f3c9e1d2b4a6087'
const line = (o: object) => `${JSON.stringify(o)}\n`

let n = 0
let root: string
let session: string
let transcript: string
let agentLog: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-jobs-'))
  const project = join(root, '-Users-someone-work-orbit')
  cpSync(FIXTURE, project, { recursive: true })
  // A fresh session id per test: a transcript's scan state is kept by path for the life of the process.
  session = `dddddddd-0000-4000-8000-${String(1000 + n++).padStart(12, '0')}`
  cpSync(join(project, SESSION), join(project, session), { recursive: true })
  writeFileSync(join(project, `${session}.jsonl`), readFileSync(join(project, `${SESSION}.jsonl`)))
  transcript = join(project, `${session}.jsonl`)
  agentLog = join(subagentsDir(transcript), `agent-${AGENT}.jsonl`)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const read = async () => (await readClaudeHistory(session, { CLAUDE_PROJECTS_DIR: root }))!
const step = (tool: { name: string; input: object } | null, text: string | null = null) =>
  line({
    type: 'assistant',
    isSidechain: true,
    agentId: AGENT,
    timestamp: '2026-12-01T17:42:00.000Z',
    message: {
      id: `msg_${n++}`,
      role: 'assistant',
      content: [...(tool ? [{ type: 'tool_use', id: `toolu_${n}`, name: tool.name, input: tool.input }] : []), ...(text ? [{ type: 'text', text }] : [])],
    },
  })

describe('background jobs named, with a running agent\'s latest step', () => {
  it('names a shell by its call\'s description and an agent by its own, each with when it started', async () => {
    const h = await read()
    expect(h.jobs).toHaveLength(2)
    expect(h.jobs).toEqual([
      { id: 'bk7x2m9qa', kind: 'shell', name: 'Run the integration suite', startedAt: '2026-12-01T17:40:06.000Z', activity: null },
      {
        id: AGENT,
        kind: 'agent',
        name: 'Build approval box',
        startedAt: '2026-12-01T17:41:43.835Z',
        // Its last tool call, past the tool results and request lines written after it; when its transcript last moved.
        activity: {
          tool: { name: 'Edit', summary: '/Users/someone/work/orbit/src/renderer/thread/OutsideApprovalCard.tsx' },
          text: null,
          at: new Date(statSync(agentLog).mtimeMs).toISOString(),
        },
      },
    ])
  })

  it('follows the agent as it works: a new tool call, then a line of text', async () => {
    await read()
    appendFileSync(agentLog, step({ name: 'Bash', input: { command: 'cd /Users/someone/work/orbit &&\n  pnpm test', description: 'Run tests' } }))
    expect((await read()).jobs![1]!.activity).toMatchObject({ tool: { name: 'Bash', summary: 'cd /Users/someone/work/orbit && pnpm test' }, text: null })
    appendFileSync(agentLog, step(null, 'The box renders;\n now wiring the answer.'))
    expect((await read()).jobs![1]!.activity).toMatchObject({ tool: null, text: 'The box renders; now wiring the answer.' })
  })

  it('reads an agent transcript again only when it moved', async () => {
    const fixed = new Date('2026-12-01T17:45:00.000Z')
    utimesSync(agentLog, fixed, fixed)
    const [, agent] = (await read()).jobs!
    expect(agent!.activity?.tool?.name).toBe('Edit')
    // Same size and mtime: the cached step stands even with the bytes swapped underneath.
    writeFileSync(agentLog, 'x'.repeat(statSync(agentLog).size))
    utimesSync(agentLog, fixed, fixed)
    expect((await describeJobs(transcript, [{ ...agent!, name: null }]))[0]!.activity).toEqual(agent!.activity)
    // Moved: only what was written since is read. Lines with no step keep the step before; a new step replaces it.
    appendFileSync(agentLog, '\n' + line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'ok' } }))
    expect((await describeJobs(transcript, [{ ...agent!, name: null }]))[0]!.activity?.tool?.name).toBe('Edit')
    appendFileSync(agentLog, step({ name: 'Grep', input: { pattern: 'TaskList' } }))
    expect((await describeJobs(transcript, [{ ...agent!, name: null }]))[0]!.activity?.tool).toEqual({ name: 'Grep', summary: 'TaskList' })
  })

  it('an agent with no transcript yet has no step; one whose tail holds no step has its write time only', async () => {
    rmSync(agentLog)
    expect((await read()).jobs![1]!.activity).toBeNull()
    writeFileSync(agentLog, line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'Go' } }))
    expect((await read()).jobs![1]!.activity).toEqual({ tool: null, text: null, at: new Date(statSync(agentLog).mtimeMs).toISOString() })
  })

  it('finds a step longer than the tail window', async () => {
    appendFileSync(agentLog, step({ name: 'Write', input: { file_path: '/Users/someone/work/orbit/big.ts', content: 'x'.repeat(ACTIVITY_TAIL_BYTES * 2) } }))
    expect((await read()).jobs![1]!.activity?.tool).toEqual({ name: 'Write', summary: '/Users/someone/work/orbit/big.ts' })
  })

  it('names a resumed agent from its metadata; a job nothing names stays unnamed, so a later read can name it', async () => {
    const jobs = await describeJobs(transcript, [
      { id: AGENT, kind: 'agent', name: null, startedAt: null },
      { id: 'zz', kind: 'agent', name: null, startedAt: null },
      { id: 'bq', kind: 'shell', name: null, startedAt: null },
      // An id that is no file name part is never looked up as a path.
      { id: '../../x', kind: 'agent', name: null, startedAt: null },
    ])
    expect(jobs.map((j) => j.name)).toEqual(['Build approval box', null, null, null])
    expect(jobs[3]!.activity).toBeNull()
  })

  it("an agent whose metadata has no description yet is named once it has one, looked up again only after a pause", async () => {
    const meta = join(subagentsDir(transcript), `agent-${AGENT}.meta.json`)
    writeFileSync(meta, JSON.stringify({ agentType: 'general-purpose', toolUseId: 'toolu_01Agent' }))
    const resumed = [{ id: AGENT, kind: 'agent' as const, name: null, startedAt: null }]
    const t0 = 1_000_000
    expect((await describeJobs(transcript, resumed, t0))[0]!.name).toBeNull()
    writeFileSync(meta, JSON.stringify({ agentType: 'general-purpose', description: 'Build approval box' }))
    // Within the pause: the miss stands, the file is not read again.
    expect((await describeJobs(transcript, resumed, t0 + META_RETRY_MS - 1))[0]!.name).toBeNull()
    expect((await describeJobs(transcript, resumed, t0 + META_RETRY_MS))[0]!.name).toBe('Build approval box')
  })

  it('a later read names a job whose launching call it read before its result', async () => {
    const launch = line({
      type: 'assistant',
      timestamp: '2026-12-01T17:50:00.000Z',
      message: { id: 'msg_l', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_late', name: 'Bash', input: { command: 'sleep 600 &&\n  echo done' } }], stop_reason: 'tool_use' },
    })
    appendFileSync(transcript, launch)
    await read()
    appendFileSync(
      transcript,
      line({
        type: 'user',
        timestamp: '2026-12-01T17:52:00.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_late', content: 'moved to the background (ID: blate)' }] },
        toolUseResult: { stdout: '', backgroundTaskId: 'blate', timedOutAfterMs: 120000 },
      }),
    )
    const h = await read()
    expect(h.jobs).toHaveLength(3)
    expect(h.jobs!.at(-1)).toMatchObject({ id: 'blate', kind: 'shell', name: 'sleep 600 && echo done', startedAt: '2026-12-01T17:52:00.000Z' })
  })
})
