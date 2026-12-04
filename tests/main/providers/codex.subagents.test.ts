// @vitest-environment node
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { fileOutsideSession } from '../../../src/main/outside/file'
import { observeFiledRuns, observeTrackedSessions, refreshJobs, type ScanChanges } from '../../../src/main/outside/observe'
import { codexSource } from '../../../src/main/outside/sources/codex'
import { dbPath } from '../../../src/main/paths'
import type { CodexCaller } from '../../../src/main/providers/codex/pages'
import type { Thread } from '../../../src/main/providers/codex/protocol/v2/Thread'
import type { ThreadListParams } from '../../../src/main/providers/codex/protocol/v2/ThreadListParams'
import type { ThreadListResponse } from '../../../src/main/providers/codex/protocol/v2/ThreadListResponse'
import { rolloutOpenTurn } from '../../../src/main/providers/codex/rollout'
import { codexSubagentJobs, SUBAGENT_QUIET_MS } from '../../../src/main/providers/codex/subagents'
import type { ProviderHistory } from '../../../src/main/providers/types'
import { openDb, stmt } from '../../../src/main/store/db'
import { markDriven, trackedSessions, upsertExternalSession } from '../../../src/main/store/external'
import { appendEvent, getRun, setRunStatus } from '../../../src/main/store/runs'
import type { BackgroundJob } from '../../../src/shared/types'

// Every rollout read goes through the real reader, counted, so a test can say which rollouts were never read.
vi.mock('../../../src/main/providers/codex/rollout', async (original) => {
  const real = await original<typeof import('../../../src/main/providers/codex/rollout')>()
  return { ...real, rolloutOpenTurn: vi.fn(real.rolloutOpenTurn) }
})

const PARENT = '019a0000-0000-7000-8000-0000000000a0'
const OTHER_PARENT = '019a0000-0000-7000-8000-0000000000b0'
const child = (n: number) => `019a0000-0000-7000-8000-0000000000a${n}`
const CREATED = 1_764_842_400

/** A spawned child as thread/list gives it: only the fields the jobs read are real. */
interface Child {
  parent: string
  thread: Thread
}

let home: string
let children: Child[]
let asked: ThreadListParams[]
/** A Codex app-server that answers thread/list from `children` in pages of `pageSize`, the way the protocol says. */
let pageSize: number
const codex: CodexCaller = {
  call: async <T,>(method: string, params: unknown): Promise<T> => {
    if (method !== 'thread/list') throw new Error(`unexpected ${method}`)
    const p = params as ThreadListParams
    asked.push(p)
    const matching = children.filter((c) => c.parent === p.parentThreadId).map((c) => c.thread)
    const start = p.cursor ? Number(p.cursor) : 0
    const end = start + pageSize
    const page: ThreadListResponse = { data: matching.slice(start, end), readStates: null, nextCursor: end < matching.length ? String(end) : null, backwardsCursor: null }
    return page as T
  },
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-codex-subagents-'))
  mkdirSync(join(home, 'sessions'))
  children = []
  asked = []
  pageSize = 50
  vi.mocked(rolloutOpenTurn).mockClear()
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const event = (type: string) => JSON.stringify({ timestamp: '2026-12-04T10:00:00.000Z', type: 'event_msg', payload: { type } })
const call = (cmd: string) =>
  JSON.stringify({ timestamp: '2026-12-04T10:00:01.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd }) } })
const RUNNING = [event('task_started'), call('pnpm test')]
const FINISHED = [...RUNNING, event('task_complete')]

const rolloutOf = (id: string) => join(home, 'sessions', `rollout-2026-12-04T10-00-00-${id}.jsonl`)

/** A spawned child of `parent` with its rollout's lines (no rollout when `lines` is null), listed by the fake app-server. */
function spawn(
  parent: string,
  id: string,
  lines: string[] | null,
  names: { nickname?: string | null; role?: string | null; name?: string | null; preview?: string } = {},
): string {
  const path = rolloutOf(id)
  if (lines) writeFileSync(path, lines.join('\n') + '\n')
  const thread = {
    id,
    parentThreadId: parent,
    path: lines ? path : null,
    createdAt: CREATED,
    updatedAt: CREATED + 60,
    agentNickname: names.nickname === undefined ? 'Euler' : names.nickname,
    agentRole: names.role ?? null,
    name: names.name ?? null,
    preview: names.preview ?? 'Fixture task',
    ephemeral: lines === null,
  } as Thread
  children.push({ parent, thread })
  return path
}

describe('codexSubagentJobs', () => {
  it("lists a parent's running children as agent jobs with their latest step, and not its finished ones or another thread's", async () => {
    spawn(PARENT, child(1), RUNNING)
    spawn(PARENT, child(2), FINISHED)
    spawn(OTHER_PARENT, child(3), RUNNING)
    const jobs = await codexSubagentJobs(codex, PARENT)
    expect(jobs).toEqual([
      {
        id: child(1),
        kind: 'agent',
        name: 'Euler',
        startedAt: new Date(CREATED * 1000).toISOString(),
        activity: { tool: { name: 'exec_command', summary: 'pnpm test' }, text: null, at: expect.any(String) },
      },
    ])
  })

  it("asks thread/list for the parent's spawned children from the index, following every page", async () => {
    pageSize = 2
    for (let n = 1; n <= 5; n++) spawn(PARENT, child(n), RUNNING)
    expect((await codexSubagentJobs(codex, PARENT))!.map((j) => j.id).sort()).toEqual([1, 2, 3, 4, 5].map(child))
    expect(asked).toHaveLength(3)
    expect(asked.map((p) => p.cursor)).toEqual([null, '2', '4'])
    for (const p of asked) expect(p).toMatchObject({ parentThreadId: PARENT, sourceKinds: ['subAgentThreadSpawn'], useStateDbOnly: true })
  })

  it('drops a child once its turn ends', async () => {
    const path = spawn(PARENT, child(1), RUNNING)
    expect((await codexSubagentJobs(codex, PARENT))!.map((j) => j.id)).toEqual([child(1)])
    appendFileSync(path, event('task_complete') + '\n')
    expect(await codexSubagentJobs(codex, PARENT)).toEqual([])
  })

  it('skips a child quiet past SUBAGENT_QUIET_MS by its mtime, without reading its rollout', async () => {
    spawn(PARENT, child(1), RUNNING)
    const quiet = spawn(PARENT, child(2), RUNNING)
    const longAgo = (Date.now() - SUBAGENT_QUIET_MS - 60_000) / 1000
    utimesSync(quiet, longAgo, longAgo)
    expect((await codexSubagentJobs(codex, PARENT))!.map((j) => j.id)).toEqual([child(1)])
    const read = vi.mocked(rolloutOpenTurn).mock.calls.map(([p]) => p)
    expect(read).toEqual([rolloutOf(child(1))])
  })

  it('names a job by nickname, else role, else the thread name, else the first line of its first message', async () => {
    spawn(PARENT, child(1), RUNNING, { nickname: null, role: 'explorer' })
    spawn(PARENT, child(2), RUNNING, { nickname: '  ', name: 'Fixture title' })
    spawn(PARENT, child(3), RUNNING, { nickname: null, preview: 'Check the fixtures\nthen report back' })
    const names = new Map((await codexSubagentJobs(codex, PARENT))!.map((j) => [j.id, j.name]))
    expect(names).toEqual(new Map([[child(1), 'explorer'], [child(2), 'Fixture title'], [child(3), 'Check the fixtures']]))
  })

  it('reads a child whose rollout is gone, or that has none, as not running', async () => {
    rmSync(spawn(PARENT, child(1), RUNNING))
    spawn(PARENT, child(2), null)
    expect(await codexSubagentJobs(codex, PARENT)).toEqual([])
    expect(rolloutOpenTurn).not.toHaveBeenCalled()
  })

  it('gives null, not none, when the app-server call fails, logging each failure once', async () => {
    spawn(PARENT, child(1), RUNNING)
    const failing: CodexCaller = { call: async () => { throw new Error('codex app-server is not running') } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await codexSubagentJobs(failing, PARENT)).toBeNull()
      expect(await codexSubagentJobs(failing, PARENT)).toBeNull()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toMatch(/codex sub-agents.*app-server is not running/)
      expect(rolloutOpenTurn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("skips only a child whose rollout cannot be read (EACCES), never its siblings, logging it once", async () => {
    spawn(PARENT, child(1), RUNNING)
    const locked = spawn(PARENT, child(2), RUNNING)
    // The designated child's read is refused as the file system refuses it; its sibling's stays real. A refusal made
    // by permission bits would not do: root reads through them.
    const read = vi.mocked(rolloutOpenTurn)
    const real = read.getMockImplementation()!
    const denied = Object.assign(new Error(`EACCES: permission denied, open '${locked}'`), { code: 'EACCES' })
    read.mockImplementation(async (path) => (path === locked ? Promise.reject(denied) : real(path)))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await codexSubagentJobs(codex, PARENT))!.map((j) => j.id)).toEqual([child(1)])
      expect((await codexSubagentJobs(codex, PARENT))!.map((j) => j.id)).toEqual([child(1)])
      expect(read.mock.calls.map(([p]) => p)).toEqual(expect.arrayContaining([rolloutOf(child(1)), locked]))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toMatch(new RegExp(`rollout of codex sub-agent ${child(2)}.*EACCES`))
    } finally {
      read.mockImplementation(real)
      warn.mockRestore()
    }
  })

  it('gives a running child with no step yet its rollout write as its sign of life', async () => {
    spawn(PARENT, child(1), [event('task_started')])
    const [job] = (await codexSubagentJobs(codex, PARENT))!
    expect(job!.activity).toEqual({ tool: null, text: null, at: expect.any(String) })
  })
})

describe('codexSource sub-agent jobs', () => {
  /** A parent's record, its latest activity `ago` ms back (null: it shows none). */
  const historyAt = (ago: number | null): ProviderHistory => ({
    turns: [],
    lastActivityAt: ago === null ? null : new Date(Date.now() - ago).toISOString(),
    precision: 's',
  })
  const history = historyAt(60_000)
  const source = (read: ProviderHistory | null = history) => codexSource({ codex, readHistory: async () => read, env: { CODEX_HOME: home } })

  it("fills a thread's record with its running children, and leaves a record without any as read", async () => {
    spawn(PARENT, child(1), RUNNING)
    expect((await source().readHistory(PARENT))?.jobs?.map((j) => j.id)).toEqual([child(1)])
    expect(await source().readHistory(OTHER_PARENT)).toEqual(history)
  })

  it('asks for the children only once the record is read, never while it is still being read', async () => {
    spawn(PARENT, child(1), RUNNING)
    let finish!: (h: ProviderHistory) => void
    const pending = new Promise<ProviderHistory>((resolve) => (finish = resolve))
    const s = codexSource({ codex, readHistory: () => pending, env: { CODEX_HOME: home } })
    const read = s.readHistory(PARENT)
    // Let every step the read could take before the record answers run: none may ask the app-server.
    await new Promise((resolve) => setImmediate(resolve))
    expect(asked).toEqual([])
    finish(history)
    expect((await read)?.jobs?.map((j) => j.id)).toEqual([child(1)])
    expect(asked).toHaveLength(1)
  })

  it('asks nothing for a thread with no record', async () => {
    spawn(PARENT, child(1), RUNNING)
    expect(await source(null).readHistory(PARENT)).toBeNull()
    expect(asked).toEqual([])
  })

  it('asks for a quiet parent whose turn is open (waiting on a long child), and not a quiet one whose turn ended', async () => {
    spawn(PARENT, child(1), RUNNING)
    const quiet = SUBAGENT_QUIET_MS + 60_000
    const turn = (status: 'in_progress' | 'completed' | 'interrupted') => ({ userText: 'Fixture ask', status, assistantFinal: null, startedAt: null, endedAt: null })
    // In progress on the app-server that reads it, or open in another process by the parent's own rollout.
    const waiting = { ...historyAt(quiet), turns: [turn('in_progress')] }
    expect((await source(waiting).readHistory(PARENT))?.jobs?.map((j) => j.id)).toEqual([child(1)])
    const elsewhere = { ...historyAt(quiet), turns: [turn('interrupted')], openElsewhere: true }
    expect((await source(elsewhere).readHistory(PARENT))?.jobs?.map((j) => j.id)).toEqual([child(1)])
    expect(asked).toHaveLength(2)
    const ended = { ...historyAt(quiet), turns: [turn('completed')] }
    expect(await source(ended).readHistory(PARENT)).toEqual(ended)
    expect(asked).toHaveLength(2)
  })

  it(`asks nothing for a parent quiet past SUBAGENT_QUIET_MS, or one whose record shows no activity`, async () => {
    spawn(PARENT, child(1), RUNNING)
    const stale = historyAt(SUBAGENT_QUIET_MS + 60_000)
    expect(await source(stale).readHistory(PARENT)).toEqual(stale)
    const timeless = historyAt(null)
    expect(await source(timeless).readHistory(PARENT)).toEqual(timeless)
    expect(asked).toEqual([])
  })

  it('refreshes to the children running now: a new one shows, a finished one drops off', async () => {
    const first = spawn(PARENT, child(1), RUNNING)
    const s = source()
    const jobs = (await s.readHistory(PARENT))!.jobs!
    spawn(PARENT, child(2), RUNNING)
    appendFileSync(first, event('task_complete') + '\n')
    expect((await s.refreshJobs!(PARENT, jobs)).map((j) => j.id)).toEqual([child(2)])
    appendFileSync(rolloutOf(child(2)), event('turn_aborted') + '\n')
    expect(await s.refreshJobs!(PARENT, jobs)).toEqual([])
  })

  it('a refresh whose listing fails keeps the jobs it was given, logging once', async () => {
    spawn(PARENT, child(1), RUNNING)
    const jobs = (await source().readHistory(PARENT))!.jobs!
    const failing = codexSource({ codex: { call: async () => { throw new Error('codex app-server refused thread/list') } }, readHistory: async () => history, env: { CODEX_HOME: home } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await failing.refreshJobs!(PARENT, jobs)).toEqual(jobs)
      expect(await failing.refreshJobs!(PARENT, jobs)).toEqual(jobs)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('sub-agent jobs of a Codex thread Orbit drives', () => {
  let db: DatabaseSync
  let runId: string
  const noChanges = (): ScanChanges => ({ goals: new Set(), tracked: false })
  const history: ProviderHistory = { turns: [], lastActivityAt: new Date(Date.now() - 60_000).toISOString(), precision: 's' }
  const source = (caller: CodexCaller = codex) => codexSource({ codex: caller, readHistory: async () => history, env: { CODEX_HOME: home } })
  /** The watcher's job pass over every session row, the Codex source's refresh wired as the watcher wires it. */
  const scan = async (caller: CodexCaller = codex): Promise<ScanChanges> => {
    const changes = noChanges()
    const s = source(caller)
    const refresh = (_p: string, ref: string, jobs: readonly BackgroundJob[]) => s.refreshJobs!(ref, jobs)
    await refreshJobs(db, { refreshJobs: refresh, log: () => {} }, changes)
    return changes
  }
  const jobIds = () => getRun(db, runId)!.outside!.jobs.map((j) => j.id)

  beforeEach(async () => {
    process.env['ORBIT_HOME'] = join(home, 'orbit')
    db = openDb(dbPath())
    // An outside Codex thread filed, then continued in Orbit: its row is driven, and its turn in Orbit just ended.
    const s = upsertExternalSession(db, {
      provider: 'codex', nativeRef: PARENT, folder: home, title: 'Fixture thread', firstMessage: 'Fixture ask',
      lastActivityAt: Date.now() - 60_000, startedIn: 'codex_app',
    })
    runId = (await fileOutsideSession(db, s.id, null, { readHistory: async () => history })).id
    expect(markDriven(db, runId, Date.now())).toBe(true)
    appendEvent(db, runId, { type: 'external.driven', model: 'gpt-5.5', defaultModel: false })
    expect(getRun(db, runId)!.outside!.driven).toBe(true)
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
  })

  it('shows the children its last turn left running on its card, and drops one once it ends', async () => {
    const first = spawn(PARENT, child(1), RUNNING)
    spawn(PARENT, child(2), FINISHED)
    expect(jobIds()).toEqual([])
    expect(await scan()).toEqual({ goals: new Set([null]), tracked: false })
    expect(jobIds()).toEqual([child(1)])
    appendFileSync(first, event('task_complete') + '\n')
    await scan()
    expect(jobIds()).toEqual([])
  })

  it('keeps its jobs when the children cannot be listed', async () => {
    spawn(PARENT, child(1), RUNNING)
    await scan()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await scan({ call: async () => { throw new Error('codex app-server went away') } })).toEqual(noChanges())
    } finally {
      warn.mockRestore()
    }
    expect(jobIds()).toEqual([child(1)])
  })

  it('asks nothing while Orbit runs a turn on it, or once its last turn in Orbit ended past SUBAGENT_QUIET_MS', async () => {
    spawn(PARENT, child(1), RUNNING)
    setRunStatus(db, runId, 'running')
    await scan()
    expect(asked).toEqual([])
    setRunStatus(db, runId, 'idle')
    stmt(db, 'UPDATE runs SET last_event_at = ? WHERE id = ?').run(Date.now() - SUBAGENT_QUIET_MS - 60_000, runId)
    await scan()
    expect(asked).toEqual([])
    expect(jobIds()).toEqual([])
  })
})

describe('sub-agent jobs of an outside Codex thread whose children cannot be listed', () => {
  let db: DatabaseSync
  let record: ProviderHistory
  let caller: CodexCaller
  const failing: CodexCaller = { call: async () => { throw new Error('codex app-server went away') } }
  const recordAt = (ago: number): ProviderHistory => ({ turns: [], lastActivityAt: new Date(Date.now() - ago).toISOString(), precision: 's' })
  // The watcher's wiring: each read asks the Codex source, over whichever app-server `caller` is now.
  const deps = () => {
    const s = codexSource({ codex: { call: (m, p) => caller.call(m, p) }, readHistory: async () => record, env: { CODEX_HOME: home } })
    return { readHistory: (_p: string, ref: string) => s.readHistory(ref), log: () => {} }
  }
  let sessionId: string

  beforeEach(() => {
    process.env['ORBIT_HOME'] = join(home, 'orbit')
    db = openDb(dbPath())
    record = recordAt(60_000)
    caller = codex
    sessionId = upsertExternalSession(db, {
      provider: 'codex', nativeRef: PARENT, folder: home, title: 'Fixture thread', firstMessage: 'Fixture ask',
      lastActivityAt: Date.now() - 60_000, startedIn: 'codex_app',
    }).id
    spawn(PARENT, child(1), RUNNING)
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
  })

  /** The parent writes again, and the next read finds the app-server unable to list its children. */
  async function writesWhileUnlisted(observe: () => Promise<unknown>): Promise<void> {
    record = recordAt(30_000)
    caller = failing
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await observe()
    } finally {
      warn.mockRestore()
    }
  }

  it('keeps a tracked session\'s stored jobs, and still stores the record\'s newer write', async () => {
    const tracked = () => trackedSessions(db, 10).find((t) => t.id === sessionId)!
    await observeTrackedSessions(db, deps())
    expect(JSON.parse(tracked().jobsText!).map((j: BackgroundJob) => j.id)).toEqual([child(1)])
    await writesWhileUnlisted(() => observeTrackedSessions(db, deps()))
    expect(JSON.parse(tracked().jobsText!).map((j: BackgroundJob) => j.id)).toEqual([child(1)])
    expect(tracked().recordActivityAt).toBe(Date.parse(record.lastActivityAt!))
  })

  it("keeps a filed run's stored jobs", async () => {
    const runId = (await fileOutsideSession(db, sessionId, null, deps())).id
    const jobIds = () => getRun(db, runId)!.outside!.jobs.map((j) => j.id)
    expect(jobIds()).toEqual([child(1)])
    await writesWhileUnlisted(() => observeFiledRuns(db, deps()))
    expect(jobIds()).toEqual([child(1)])
    expect(getRun(db, runId)!.outside!.recordActivityAt).toBe(record.lastActivityAt)
  })

  it('drops the jobs once a listing succeeds and shows none running', async () => {
    await observeTrackedSessions(db, deps())
    appendFileSync(rolloutOf(child(1)), event('task_complete') + '\n')
    record = recordAt(30_000)
    await observeTrackedSessions(db, deps())
    expect(trackedSessions(db, 10).find((t) => t.id === sessionId)!.jobsText).toBeNull()
  })
})
