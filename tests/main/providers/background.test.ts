import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOOP_EXPIRY_MS, OLD_LOOP_EXPIRY_MS, SCAN_CHUNK_BYTES, WAKE_GRACE_MS } from '../../../src/main/providers/claude/background'
import { CLAUDE_TAIL_BYTES, pendingClaudeJobs, readClaudeHistory } from '../../../src/main/providers/claude/history'
import { stopLoopText } from '../../../src/main/providers/claude/stopLoop'
import { BACKGROUND_STALE_AFTER_MS } from '../../../src/shared/status'

// An hour before this run, on a whole minute: jobs read against the real clock (pendingClaudeJobs' now, file times)
// must not expire because the calendar moved past a fixed date (a loop expires 7 or 30 days after it was created).
const T = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000).toISOString()
const line = (o: object) => `${JSON.stringify(o)}\n`

/** A Bash call run with run_in_background, as the CLI records its result. */
const shellStarted = (id: string) =>
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: `Command running in background with ID: ${id}.` }] },
    toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id },
  })
/** An Agent call run in the background. */
const agentStarted = (id: string) =>
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: 'Async agent launched successfully.' }] },
    toolUseResult: { isAsync: true, status: 'async_launched', agentId: id, description: 'Review' },
  })
/** A dynamic workflow the Workflow tool launched, as claude records its result (no isAsync, no agentId). */
const workflowStarted = (id: string, runId: string, name = 'review-panel') =>
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: 'Workflow launched in the background.' }] },
    toolUseResult: {
      status: 'async_launched',
      taskId: id,
      taskType: 'local_workflow',
      workflowName: name,
      runId,
      summary: 'Workflow started',
      transcriptDir: `/Users/someone/.claude/projects/-Users-someone-work/session/subagents/workflows/${runId}`,
      scriptPath: `/Users/someone/.claude/projects/-Users-someone-work/session/workflows/scripts/${name}-${runId}.js`,
    },
  })
const notificationText = (id: string, status: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>`
/** The report of a finished job, delivered to the session as a system prompt. */
const notified = (id: string, status = 'completed') =>
  line({ type: 'user', timestamp: T, promptSource: 'system', origin: { kind: 'task-notification' }, message: { role: 'user', content: notificationText(id, status) } })
/** The same report as the CLI queues it, before it is delivered. */
const queued = (id: string, status = 'completed') => line({ type: 'queue-operation', operation: 'enqueue', timestamp: T, content: notificationText(id, status) })
/** SendMessage resuming a subagent that reported back. */
const resumed = (id: string) =>
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_r_${id}`, content: `Resuming agent ${id}` }] },
    toolUseResult: { success: true, message: `Resuming agent ${id}`, resumedAgentId: id, revivedAgentId: id },
  })
/** Claude stopping a job itself: no notification follows. */
const stopped = (id: string) =>
  line({ type: 'assistant', timestamp: T, message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_s_${id}`, name: 'TaskStop', input: { task_id: id } }], stop_reason: 'tool_use' } })
/** /loop scheduling its prompt (as recorded by claude 2.1.319): Claude's CronCreate call, then its result naming the job. */
const loopCreated = (id: string, prompt: string, recurring = true, nextFireAt = 1796321885115.9863, version: string | null = '2.1.319') =>
  line({
    type: 'assistant',
    timestamp: T,
    message: { id: `msg_c_${id}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_c_${id}`, name: 'CronCreate', input: { cron: '*/1 * * * *', prompt, recurring } }], stop_reason: 'tool_use' },
  }) +
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_c_${id}`, content: `Scheduled recurring job ${id} (Every minute). Session-only (not written to disk, dies when Claude exits).` }] },
    toolUseResult: { id, humanSchedule: 'Every minute', recurring, durable: false, nextFireAt },
    ...(version ? { version } : {}),
  })
/** A scheduled prompt firing (at `at`): the CLI delivers it to the session with no message from Orbit. */
const loopFired = (prompt: string, at = T) =>
  line({ type: 'user', timestamp: at, isMeta: true, promptSource: 'system', wakeupSource: 'schedule_wakeup', turnOrigin: 'scheduled', message: { role: 'user', content: prompt } })
/** A self-paced loop (/loop with no interval) scheduling its next wakeup, as recorded by claude 2.1.319. */
const wakeScheduled = (n: number, prompt: string, scheduledFor: number) =>
  line({
    type: 'assistant',
    timestamp: T,
    message: { id: `msg_w_${n}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_w_${n}`, name: 'ScheduleWakeup', input: { delaySeconds: 1200, prompt, reason: 'Check again' } }], stop_reason: 'tool_use' },
  }) +
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_w_${n}`, content: 'Next wakeup scheduled for 15:47:00 (in 1205s).' }] },
    toolUseResult: { scheduledFor, clampedDelaySeconds: 1200, wasClamped: false },
  })
/** A self-paced loop stopped (ScheduleWakeup with stop: true). */
const wakeStopped = line({
  type: 'assistant',
  timestamp: T,
  message: { id: 'msg_ws', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_ws', name: 'ScheduleWakeup', input: { stop: true } }], stop_reason: 'tool_use' },
}) + line({
  type: 'user',
  timestamp: T,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ws', content: 'Loop stopped: cancelled 1 pending wakeup(s).' }] },
  toolUseResult: { scheduledFor: 0, clampedDelaySeconds: 0, wasClamped: false, stopped: true, cancelledWakeups: 1 },
})
/** Claude cancelling a scheduled job. */
const deleteCalled = (id: string) =>
  line({ type: 'assistant', timestamp: T, message: { id: `msg_d_${id}`, role: 'assistant', content: [{ type: 'tool_use', id: `toolu_d_${id}`, name: 'CronDelete', input: { id } }], stop_reason: 'tool_use' } })
/** That call's result: done, or declined (an error result, as the CLI records a denied tool call). */
const deleteResult = (id: string, declined = false) =>
  line({
    type: 'user',
    timestamp: T,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_d_${id}`, content: declined ? 'Declined in Orbit' : `Cancelled job ${id}.`, ...(declined ? { is_error: true } : {}) }] },
    toolUseResult: declined ? 'Error: Declined in Orbit' : { id },
  })
const loopDeleted = (id: string) => deleteCalled(id) + deleteResult(id)
const ended = line({ type: 'assistant', timestamp: T, message: { id: 'msg_end', role: 'assistant', content: [{ type: 'text', text: 'Started the review.' }], stop_reason: 'end_turn' } })
const prompt = line({ type: 'user', timestamp: T, promptSource: 'sdk', message: { role: 'user', content: 'Run the review' } })

describe('background jobs in a Claude history read', () => {
  let root: string
  let dir: string
  let n = 0
  const env = () => ({ CLAUDE_PROJECTS_DIR: root })
  /** A fresh session per test: the scan state is kept by transcript path for the life of the process. */
  let session: string
  let path: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-background-'))
    dir = join(root, '-Users-someone-work')
    mkdirSync(dir)
    session = `cccccccc-0000-4000-8000-${String(n++).padStart(12, '0')}`
    path = join(dir, `${session}.jsonl`)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  const jobs = async (ref = session) => (await readClaudeHistory(ref, env()))!.jobs?.length ?? 0
  /** Every read made through a file handle while `run` runs: [position, length]. */
  async function readsDuring(run: () => Promise<unknown>): Promise<[number, number][]> {
    const probe = await open(path, 'r')
    const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => unknown }
    await probe.close()
    const spy = vi.spyOn(proto, 'read')
    await run()
    const reads = spy.mock.calls.map((c) => [c[3] as number, c[2] as number] as [number, number])
    spy.mockRestore()
    return reads
  }

  it('pendingClaudeJobs counts the running jobs from where the last scan stopped, reading only what was written since', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + agentStarted('a1') + ended)
    // Written just now: the jobs count without reading any agent's own transcript.
    const now = Date.now()
    expect((await pendingClaudeJobs(session, env(), now)).map((j) => j.id).sort()).toEqual(['a1', 'b1'])
    const before = statSync(path).size
    appendFileSync(path, notified('b1'))
    const reads = await readsDuring(() => pendingClaudeJobs(session, env(), Date.now()))
    expect(reads.every(([at]) => at >= before)).toBe(true)
    expect((await pendingClaudeJobs(session, env(), Date.now())).map((j) => j.id)).toEqual(['a1'])
    // Gone quiet past the staleness bound, with nothing written by the agent itself: it no longer counts.
    expect(await pendingClaudeJobs(session, env(), Date.now() + BACKGROUND_STALE_AFTER_MS + 60_000)).toEqual([])
    appendFileSync(path, notified('a1'))
    expect(await pendingClaudeJobs(session, env(), Date.now())).toEqual([])
    // No transcript: none.
    expect(await pendingClaudeJobs('dddddddd-0000-4000-8000-000000000999', env(), Date.now())).toEqual([])
  })

  it('a live loop does not hide a running agent whose own transcript is what keeps it live (B5)', async () => {
    writeFileSync(path, prompt + agentStarted('a1') + loopCreated('2ba80af3', 'say LOOP-TICK') + ended)
    expect((await pendingClaudeJobs(session, env(), Date.now())).map((j) => j.id).sort()).toEqual(['2ba80af3', 'a1'])
    // The session goes quiet; the agent keeps writing its own transcript.
    appendFileSync(path, line({ type: 'system', timestamp: T, subtype: 'noop' }))
    const old = new Date(Date.now() - 2 * BACKGROUND_STALE_AFTER_MS)
    utimesSync(path, old, old)
    const agents = join(dir, session, 'subagents')
    mkdirSync(agents, { recursive: true })
    writeFileSync(
      join(agents, 'agent-a1.jsonl'),
      line({ type: 'assistant', isSidechain: true, agentId: 'a1', timestamp: T, message: { id: 'msg_a', role: 'assistant', content: [{ type: 'text', text: 'Still reviewing' }] } }),
    )
    expect((await pendingClaudeJobs(session, env(), Date.now())).map((j) => j.id).sort()).toEqual(['2ba80af3', 'a1'])
  })

  it("a live loop does not hide a running workflow whose agents' transcripts are what keep it live", async () => {
    const runId = 'wf_0a1b2c3d-4e5'
    writeFileSync(path, prompt + workflowStarted('w1a2b3c4d', runId) + loopCreated('2ba80af3', 'say LOOP-TICK') + ended)
    expect((await pendingClaudeJobs(session, env(), Date.now())).map((j) => j.id).sort()).toEqual(['2ba80af3', 'w1a2b3c4d'])
    // The session goes quiet; one of the workflow's agents keeps writing its own transcript.
    appendFileSync(path, line({ type: 'system', timestamp: T, subtype: 'noop' }))
    const old = new Date(Date.now() - 2 * BACKGROUND_STALE_AFTER_MS)
    utimesSync(path, old, old)
    const agents = join(dir, session, 'subagents', 'workflows', runId)
    mkdirSync(agents, { recursive: true })
    writeFileSync(
      join(agents, 'agent-x1.jsonl'),
      line({ type: 'assistant', isSidechain: true, agentId: 'x1', timestamp: T, message: { id: 'msg_x', role: 'assistant', content: [{ type: 'text', text: 'Still reviewing' }] } }),
    )
    expect((await pendingClaudeJobs(session, env(), Date.now())).map((j) => j.id).sort()).toEqual(['2ba80af3', 'w1a2b3c4d'])
  })

  it('counts background shells and subagents started and not yet reported', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + agentStarted('a1') + ended)
    expect(await jobs()).toBe(2)
  })

  it('a task notification of any status ends a job, queued or delivered; a subagent is named by its agentId', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + shellStarted('b2') + agentStarted('a1') + agentStarted('a2') + ended)
    appendFileSync(path, queued('b1', 'completed') + notified('a1', 'failed') + notified('b2', 'killed'))
    expect(await jobs()).toBe(1)
  })

  it('SendMessage resuming a subagent that reported back starts it again, until its next report', async () => {
    writeFileSync(path, prompt + agentStarted('a1') + notified('a1'))
    expect(await jobs()).toBe(0)
    appendFileSync(path, resumed('a1'))
    expect(await jobs()).toBe(1)
    appendFileSync(path, queued('a1'))
    expect(await jobs()).toBe(0)
    // The same, read in one first scan.
    const other = `cccccccc-0000-4000-9000-${String(n++).padStart(12, '0')}`
    writeFileSync(join(dir, `${other}.jsonl`), prompt + agentStarted('a2') + notified('a2') + resumed('a2'))
    expect(await jobs(other)).toBe(1)
  })

  it('a launched workflow is a workflow job named by its workflow, running until its notification, read at once or later', async () => {
    writeFileSync(path, prompt + workflowStarted('w1a2b3c4d', 'wf_0a1b2c3d-4e5') + ended)
    const read = async () => (await readClaudeHistory(session, env()))!.jobs ?? []
    expect(await read()).toEqual([{ id: 'w1a2b3c4d', kind: 'workflow', name: 'review-panel', runId: 'wf_0a1b2c3d-4e5', startedAt: T, activity: null }])
    // Still running: the session writes on; the job stays.
    appendFileSync(path, prompt + ended)
    expect((await read()).map((j) => j.id)).toEqual(['w1a2b3c4d'])
    // A second one launched after the first read is seen by the resumed scan; each ends with its own notification.
    appendFileSync(path, workflowStarted('w9z8y7x6v', 'wf_9f8e7d6c-5b4', 'design-pass'))
    expect((await read()).map((j) => [j.id, j.kind, j.name])).toEqual([
      ['w1a2b3c4d', 'workflow', 'review-panel'],
      ['w9z8y7x6v', 'workflow', 'design-pass'],
    ])
    appendFileSync(path, queued('w1a2b3c4d', 'completed'))
    expect((await read()).map((j) => j.id)).toEqual(['w9z8y7x6v'])
    appendFileSync(path, notified('w9z8y7x6v', 'killed'))
    expect(await read()).toEqual([])
  })

  it('a workflow ends when its notification says failed or stopped, or when Claude stops it', async () => {
    writeFileSync(path, prompt + workflowStarted('wa', 'wf_a') + workflowStarted('wb', 'wf_b') + workflowStarted('wc', 'wf_c') + agentStarted('a1') + ended)
    expect(await jobs()).toBe(4)
    appendFileSync(path, notified('wa', 'failed') + queued('wb', 'stopped') + stopped('wc'))
    expect((await readClaudeHistory(session, env()))!.jobs!.map((j) => j.id)).toEqual(['a1'])
  })

  it('a launch result with no run id is no workflow job', async () => {
    const noRun = workflowStarted('wx', 'wf_x').replace('"runId":"wf_x",', '')
    writeFileSync(path, prompt + noRun + ended)
    expect(noRun).not.toContain('"runId"')
    expect(await jobs()).toBe(0)
  })

  it('Claude stopping a job (TaskStop, which writes no notification) ends it', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + stopped('b1'))
    expect(await jobs()).toBe(0)
  })

  it('text quoted in a tool result and sidechain lines never start or end a job', async () => {
    const quoted = line({
      type: 'user',
      timestamp: T,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: `"backgroundTaskId":"bX" ${notificationText('b1', 'completed')}` }] },
      toolUseResult: { stdout: `"backgroundTaskId":"bX" ${notificationText('b1', 'completed')}` },
    })
    const sidechain = JSON.parse(shellStarted('bS')) as Record<string, unknown>
    writeFileSync(path, prompt + shellStarted('b1') + quoted + line({ ...sidechain, isSidechain: true }))
    expect(await jobs()).toBe(1)
    // The same lines read by a resumed scan count the same.
    appendFileSync(path, quoted + line({ ...sidechain, isSidechain: true }))
    expect(await jobs()).toBe(1)
  })

  it('a later read reads only what was written since, and nothing more when nothing was', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + ended)
    await jobs()
    const before = statSync(path).size
    const more = agentStarted('a1')
    appendFileSync(path, more)
    let count: number | undefined
    // The history's own tail read, then the scan of the new bytes alone.
    expect(await readsDuring(async () => (count = await jobs()))).toEqual([
      [0, before + Buffer.byteLength(more)],
      [before, Buffer.byteLength(more)],
    ])
    expect(count).toBe(2)
    expect(await readsDuring(() => jobs())).toEqual([[0, before + Buffer.byteLength(more)]])
  })

  it('does not recopy the growing prefix of a multi-chunk line on each read', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + ended)
    await jobs()
    const notice = notified('b1')
    const prefix = ' '.repeat(8 * SCAN_CHUNK_BYTES)
    appendFileSync(path, prefix + notice.slice(0, -1))
    const concat = vi.spyOn(Buffer, 'concat')
    expect(await jobs()).toBe(1)
    const copied = concat.mock.calls.reduce((sum, [parts]) => sum + parts.reduce((n, part) => n + part.length, 0), 0)
    concat.mockRestore()
    expect(copied).toBeLessThanOrEqual(prefix.length * 2)
    appendFileSync(path, '\n')
    expect(await jobs()).toBe(0)
  })

  it('a long stretch written since is read in fixed chunks', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + ended)
    await jobs()
    const before = statSync(path).size
    const filler = line({ type: 'api-request-blob', blob: 'x'.repeat(64 * 1024) })
    appendFileSync(path, filler.repeat(Math.ceil((SCAN_CHUNK_BYTES * 1.5) / filler.length)) + notified('b1'))
    let count: number | undefined
    const reads = await readsDuring(async () => (count = await jobs()))
    const scanReads = reads.filter(([at]) => at >= before)
    expect(scanReads.length).toBeGreaterThan(1)
    for (const [, length] of scanReads) expect(length).toBeLessThanOrEqual(SCAN_CHUNK_BYTES)
    expect(count).toBe(0)
  })

  it('a line still being written waits for the next read', async () => {
    const notice = notified('b1')
    writeFileSync(path, prompt + shellStarted('b1') + notice.slice(0, 40))
    expect(await jobs()).toBe(1)
    appendFileSync(path, notice.slice(40))
    expect(await jobs()).toBe(0)
  })

  it('a job started before the tail window is not seen at first; one seen stays known as the record grows past it', async () => {
    const filler = line({ type: 'api-request-blob', blob: 'x'.repeat(64 * 1024) })
    const bulk = filler.repeat(Math.ceil((CLAUDE_TAIL_BYTES * 1.5) / filler.length))
    writeFileSync(path, prompt + shellStarted('b0') + bulk + agentStarted('a1'))
    expect(await jobs()).toBe(1)
    appendFileSync(path, bulk + bulk)
    expect(await jobs()).toBe(1)
  })

  it('a tail window inside one long unfinished line finishes at its start, and the lines after it still count', async () => {
    const huge = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(CLAUDE_TAIL_BYTES + 4096) })
    writeFileSync(path, prompt + shellStarted('b1') + huge.slice(0, CLAUDE_TAIL_BYTES + 1024))
    const windowStart = statSync(path).size - CLAUDE_TAIL_BYTES
    expect(await jobs()).toBe(0)
    appendFileSync(path, `${huge.slice(CLAUDE_TAIL_BYTES + 1024)}\n${agentStarted('a1')}`)
    const reads = await readsDuring(() => jobs())
    // The scan resumes where the window started, not part way into the line it cut.
    expect(reads.some(([at]) => at === windowStart)).toBe(true)
    expect(await jobs()).toBe(1)
  })

  it('reads at once scan one after another: the new bytes are read once, and every read sees the jobs', async () => {
    writeFileSync(path, prompt + shellStarted('b1'))
    await jobs()
    const before = statSync(path).size
    appendFileSync(path, agentStarted('a1') + notified('b1'))
    let counts: (number | undefined)[] = []
    const reads = await readsDuring(async () => (counts = await Promise.all([jobs(), jobs(), jobs()])))
    expect(counts).toEqual([1, 1, 1])
    expect(reads.filter(([at]) => at === before)).toHaveLength(1)
    appendFileSync(path, agentStarted('a2'))
    expect(await jobs()).toBe(2)
  })

  it('a transcript replaced by a smaller one is scanned afresh', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + shellStarted('b2') + ended)
    expect(await jobs()).toBe(2)
    writeFileSync(path, prompt + agentStarted('a1'))
    expect(await jobs()).toBe(1)
  })

  it('a turn that ended with a job still running reports it; the report ends it', async () => {
    writeFileSync(path, prompt + shellStarted('b1') + ended)
    const first = await readClaudeHistory(session, env())
    expect(first?.turns.at(-1)?.status).toBe('completed')
    expect(first?.jobs).toHaveLength(1)
    appendFileSync(path, notified('b1'))
    expect((await readClaudeHistory(session, env()))?.jobs).toBeUndefined()
  })

  it('gives the agent hours its background work: each finished agent, shell or workflow from start to end, a running one open, never a loop', async () => {
    const t0 = Date.parse(T) - 60 * 60_000
    const at = (s: string, min: number) => s.replaceAll(T, new Date(t0 + min * 60_000).toISOString())
    const iso = (min: number) => new Date(t0 + min * 60_000).toISOString()
    writeFileSync(
      path,
      at(prompt, 0) + at(shellStarted('b1'), 1) + at(agentStarted('a1'), 2) + at(workflowStarted('w1a2b3c4d', 'wf_0a1b2c3d-4e5'), 3) +
        at(loopCreated('2ba80af3', 'say LOOP-TICK'), 4) + at(ended, 5) + at(notified('b1'), 10) + at(stopped('w1a2b3c4d'), 20),
    )
    const history = await readClaudeHistory(session, env())
    expect(history?.background).toEqual([
      { id: `b1@${iso(1)}`, startedAt: iso(1), endedAt: iso(10) },
      { id: `w1a2b3c4d@${iso(3)}`, startedAt: iso(3), endedAt: iso(20) },
      { id: `a1@${iso(2)}`, startedAt: iso(2), endedAt: null, lastAt: null },
    ])
    // Its report ends the agent too: nothing runs, and its span is closed.
    appendFileSync(path, at(notified('a1'), 30))
    expect((await readClaudeHistory(session, env()))?.background).toEqual([
      { id: `b1@${iso(1)}`, startedAt: iso(1), endedAt: iso(10) },
      { id: `w1a2b3c4d@${iso(3)}`, startedAt: iso(3), endedAt: iso(20) },
      { id: `a1@${iso(2)}`, startedAt: iso(2), endedAt: iso(30) },
    ])
  })

  it('gives each run of an agent SendMessage resumed a span of its own', async () => {
    const t0 = Date.parse(T) - 60 * 60_000
    const at = (s: string, min: number) => s.replaceAll(T, new Date(t0 + min * 60_000).toISOString())
    const iso = (min: number) => new Date(t0 + min * 60_000).toISOString()
    writeFileSync(path, at(prompt, 0) + at(agentStarted('a1'), 1) + at(ended, 2) + at(notified('a1'), 10) + at(resumed('a1'), 20) + at(notified('a1'), 30))
    expect((await readClaudeHistory(session, env()))?.background).toEqual([
      { id: `a1@${iso(1)}`, startedAt: iso(1), endedAt: iso(10) },
      { id: `a1@${iso(20)}`, startedAt: iso(20), endedAt: iso(30) },
    ])
  })

  it('a session with no background work gives none', async () => {
    writeFileSync(path, prompt + loopCreated('2ba80af3', 'say LOOP-TICK') + ended)
    expect((await readClaudeHistory(session, env()))?.background).toBeUndefined()
  })

  it('a scheduled loop starts a loop job and its delete ends it', async () => {
    writeFileSync(path, prompt + loopCreated('2ba80af3', 'say LOOP-TICK\nevery time') + ended + loopFired('say LOOP-TICK\nevery time'))
    // Named by its prompt on one line; it keeps running through its firings.
    // A recurring job created on claude 2.1.319 expires 7 days after it was created.
    const until = new Date(Date.parse(T) + OLD_LOOP_EXPIRY_MS).toISOString()
    expect((await readClaudeHistory(session, env()))?.jobs).toEqual([
      { id: '2ba80af3', kind: 'loop', name: 'say LOOP-TICK every time', startedAt: T, until, activity: null },
    ])
    // Never stale while it is scheduled: still running long after the record last moved.
    expect((await pendingClaudeJobs(session, env(), Date.now() + BACKGROUND_STALE_AFTER_MS + 3_600_000)).map((j) => j.kind)).toEqual(['loop'])
    appendFileSync(path, loopDeleted('2ba80af3'))
    expect(await jobs()).toBe(0)
    // The same lines read in one first scan.
    const other = `cccccccc-0000-4000-a000-${String(n++).padStart(12, '0')}`
    writeFileSync(join(dir, `${other}.jsonl`), prompt + loopCreated('2ba80af3', 'say LOOP-TICK') + loopDeleted('2ba80af3'))
    expect(await jobs(other)).toBe(0)
  })

  it('a CronDelete ends its loop by its result: a declined one leaves it running, read at once or later', async () => {
    writeFileSync(path, prompt + loopCreated('2ba80af3', 'say LOOP-TICK') + ended + deleteCalled('2ba80af3'))
    // The call alone ends nothing.
    expect(await jobs()).toBe(1)
    appendFileSync(path, deleteResult('2ba80af3', true))
    expect(await jobs()).toBe(1)
    const other = `cccccccc-0000-4000-b000-${String(n++).padStart(12, '0')}`
    writeFileSync(join(dir, `${other}.jsonl`), prompt + loopCreated('2ba80af3', 'say LOOP-TICK') + deleteCalled('2ba80af3') + deleteResult('2ba80af3', true))
    expect(await jobs(other)).toBe(1)
  })

  it('a one-shot loop counts until it is due (with the grace); with no due time or start, a loop counts until it would expire', async () => {
    const due = Date.parse(T) + 3_600_000
    const noTime = (o: string) => JSON.stringify({ ...JSON.parse(o), timestamp: undefined }) + '\n'
    const noDue = (o: string) => {
      const e = JSON.parse(o) as { toolUseResult: Record<string, unknown> }
      delete e.toolUseResult['nextFireAt']
      return JSON.stringify(e) + '\n'
    }
    const [call, result] = loopCreated('aaaa0003', 'recurring, no time').split('\n')
    const [oneCall, oneResult] = loopCreated('aaaa0002', 'no due time', false).split('\n')
    const before = Date.now()
    writeFileSync(path, prompt + loopCreated('aaaa0001', 'check the deploy', false, due) + oneCall + '\n' + noDue(oneResult!) + call + '\n' + noTime(result!) + ended)
    const jobsNow = (await readClaudeHistory(session, env()))!.jobs!
    const until = (id: string) => Date.parse(jobsNow.find((j) => j.id === id)!.until!)
    expect(until('aaaa0001')).toBe(due + WAKE_GRACE_MS)
    // No due time: the expiry from the line's time (created on 2.1.319: 7 days).
    expect(until('aaaa0002')).toBe(Date.parse(T) + OLD_LOOP_EXPIRY_MS)
    // No readable time: the expiry from when it was read.
    expect(until('aaaa0003')).toBeGreaterThanOrEqual(before + OLD_LOOP_EXPIRY_MS)
    expect(until('aaaa0003')).toBeLessThanOrEqual(Date.now() + OLD_LOOP_EXPIRY_MS)
    // Past its due time and grace with no firing: it no longer counts.
    expect((await pendingClaudeJobs(session, env(), due + WAKE_GRACE_MS + 1)).map((j) => j.id)).toEqual(['aaaa0002', 'aaaa0003'])
  })

  it('a one-shot loop ends at the first firing once it is due, whatever that firing says; a recurring one does not', async () => {
    const due = Date.parse(T) + 3_600_000
    writeFileSync(path, prompt + loopCreated('aaaa0001', 'check the deploy', false, due) + loopCreated('aaaa0002', 'say LOOP-TICK') + ended)
    expect(await jobs()).toBe(2)
    // The recurring loop fires before the one-shot is due: both still run.
    appendFileSync(path, loopFired('say LOOP-TICK', new Date(due - 60_000).toISOString()))
    expect(await jobs()).toBe(2)
    // A firing once it is due, even one whose text is not its prompt (a skill the CLI expanded), ends it.
    appendFileSync(path, loopFired('/review-pr 1234', new Date(due + 1_000).toISOString()))
    expect((await readClaudeHistory(session, env()))?.jobs?.map((j) => j.id)).toEqual(['aaaa0002'])
  })

  it('a self-paced loop runs while a wakeup is pending, moves on with each new one, and a stop ends it', async () => {
    const first = Date.parse(T) + 20 * 60_000
    writeFileSync(path, prompt + wakeScheduled(1, 'check CI', first) + ended)
    const wake = (at: number) => new Date(at + WAKE_GRACE_MS).toISOString()
    expect((await readClaudeHistory(session, env()))?.jobs).toEqual([
      { id: 'loop-wakeup', kind: 'loop', name: 'check CI', startedAt: T, until: wake(first), activity: null },
    ])
    // Its time passes with no new wakeup: it no longer counts.
    expect(await pendingClaudeJobs(session, env(), first + WAKE_GRACE_MS + 1)).toEqual([])
    // A new wakeup moves it on: one loop still, named by the newest prompt, started when the first was scheduled.
    const second = first + 20 * 60_000
    appendFileSync(path, wakeScheduled(2, 'check CI again', second))
    expect((await pendingClaudeJobs(session, env(), first + WAKE_GRACE_MS + 1)).map((j) => [j.id, j.name, j.until])).toEqual([
      ['loop-wakeup', 'check CI again', wake(second)],
    ])
    appendFileSync(path, wakeStopped)
    expect(await jobs()).toBe(0)
  })

  it("the turn Stop starts to end the loops is no turn of the record's: its message, calls, results and answer are skipped", async () => {
    const later = new Date(Date.parse(T) + 30 * 60_000).toISOString()
    const text = stopLoopText([{ id: '2ba80af3' }])
    const at = (o: object) => line({ timestamp: later, ...o })
    const stopTurn =
      at({ type: 'user', promptSource: 'sdk', message: { role: 'user', content: text } }) +
      at({ type: 'last-prompt', lastPrompt: text }) +
      at({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'ts1', name: 'ToolSearch', input: { query: 'select:CronDelete' } }] } }) +
      at({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ts1', content: 'loaded' }] } }) +
      at({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_d_2ba80af3', name: 'CronDelete', input: { id: '2ba80af3' } }] } }) +
      at({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_d_2ba80af3', content: 'Cancelled job 2ba80af3.' }] }, toolUseResult: { id: '2ba80af3' } }) +
      at({ type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'Loop stopped.' }], stop_reason: 'end_turn' } })
    writeFileSync(path, prompt + loopCreated('2ba80af3', 'say LOOP-TICK') + ended + stopTurn)
    const history = await readClaudeHistory(session, env())
    // One turn, Chad's, whose prompt the stop message's last-prompt line does not take; the job still ended (the job
    // scan reads every line).
    expect(history?.turns.map((t) => [t.userText, t.assistantFinal])).toEqual([['Run the review', 'Started the review.']])
    expect(history?.jobs).toBeUndefined()
  })

  it('the tag typed by a person stays their prompt: in a terminal, and in the Claude app (sdk, with a human origin)', async () => {
    const text = stopLoopText([{ id: 'x' }])
    const terminal = line({ type: 'user', timestamp: T, promptSource: 'user', message: { role: 'user', content: text } })
    const app = line({ type: 'user', timestamp: T, promptSource: 'sdk', origin: { kind: 'human' }, message: { role: 'user', content: text } })
    for (const typed of [terminal, app]) {
      const other = `cccccccc-0000-4000-c000-${String(n++).padStart(12, '0')}`
      writeFileSync(join(dir, `${other}.jsonl`), prompt + ended + typed)
      const history = await readClaudeHistory(other, env())
      expect(history?.turns).toHaveLength(2)
      expect(history?.turns[1]?.userText).toContain('The user pressed Stop in Orbit')
      // No personal name in a prompt Orbit ships (K10).
      expect(history?.turns[1]?.userText).not.toMatch(/Chad/)
    }
  })

  it('a loop firing after the turn Stop started is read as a turn of its own', async () => {
    const stop = line({ type: 'user', timestamp: T, promptSource: 'sdk', message: { role: 'user', content: stopLoopText([{ id: '2ba80af3' }]) } })
    const deleting = line({ type: 'assistant', timestamp: T, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'd1', name: 'CronDelete', input: { id: '2ba80af3' } }], stop_reason: 'tool_use' } })
    const tickAnswer = line({ type: 'assistant', timestamp: T, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'LOOP-TICK' }], stop_reason: 'end_turn' } })
    // The stop turn never ended (its child was stopped); the next firing is read as it would be with no stop turn.
    writeFileSync(path, prompt + ended + stop + deleting + loopFired('say LOOP-TICK') + tickAnswer)
    const other = `cccccccc-0000-4000-d000-${String(n++).padStart(12, '0')}`
    writeFileSync(join(dir, `${other}.jsonl`), prompt + ended + loopFired('say LOOP-TICK') + tickAnswer)
    const turns = (await readClaudeHistory(session, env()))?.turns
    expect(turns?.at(-1)?.assistantFinal).toBe('LOOP-TICK')
    expect(turns).toEqual((await readClaudeHistory(other, env()))?.turns)
  })

  it('a recurring job expires 7 days after it was created on claude before 2.1.330, 30 days from it, and 30 when the version is unknown', async () => {
    writeFileSync(path, prompt + loopCreated('aaaa0001', 'old', true, 0, '2.1.329') + loopCreated('aaaa0002', 'new', true, 0, '2.1.330') + loopCreated('aaaa0003', 'unknown', true, 0, null))
    const day = 24 * 3_600_000
    expect(OLD_LOOP_EXPIRY_MS).toBe(7 * day)
    expect(LOOP_EXPIRY_MS).toBe(30 * day)
    const after = (ms: number) => new Date(Date.parse(T) + ms).toISOString()
    expect((await readClaudeHistory(session, env()))?.jobs?.map((j) => [j.id, j.until])).toEqual([
      ['aaaa0001', after(7 * day)],
      ['aaaa0002', after(30 * day)],
      ['aaaa0003', after(30 * day)],
    ])
  })
})
