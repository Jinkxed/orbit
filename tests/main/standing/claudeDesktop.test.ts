// @vitest-environment node
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeCoworkStanding, claudeDesktopStanding, nextCronFire, parseTasksFile } from '../../../src/main/standing/claudeDesktop'
import { ClaudeAppState } from '../../../src/main/outside/sources/claude'
import type { AppState } from '../../../src/main/outside/sources/types'
import { STANDING_RUNS_MAX } from '../../../src/shared/standing'

/** A scan's Claude app state holding these desktop sessions, and these Cowork ones. */
const scanOf = (desktop: [string, AppState][], cowork: [string, AppState][] = []): ClaudeAppState => new ClaudeAppState(new Map(desktop), new Map(cowork))

let root: string
let sessions: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-standing-'))
  sessions = join(root, 'claude-code-sessions')
  env = { CLAUDE_DESKTOP_SESSIONS_DIR: sessions }
})
afterEach(() => {
  chmodSync(root, 0o700)
  rmSync(root, { recursive: true, force: true })
})

/** Local noon on 2026-12-04, a Friday. */
const NOW = new Date(2026, 11, 4, 12, 0).getTime()
const make = () => claudeDesktopStanding({ env, now: () => NOW })

/** One task as the desktop app writes it, with placeholder values; `over` replaces fields (undefined removes one). */
const task = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'placeholder-task',
  displayName: 'Placeholder brief',
  cronExpression: '30 6 * * 1-5',
  enabled: true,
  filePath: '/Users/placeholder/.claude/scheduled-tasks/placeholder-task/SKILL.md',
  createdAt: 1_790_000_000_000,
  lastRunAt: '2026-12-04T11:31:00.000Z',
  lastScheduledFor: '2026-12-04T11:30:00.000Z',
  cwd: '/Users/placeholder/fixture',
  permissionMode: 'auto',
  permissionModeCarried: true,
  notifySessionId: 'local_placeholder-notify',
  ...over,
})

function tasksFile(body: unknown, org = join('acct', 'org')): void {
  mkdirSync(join(sessions, org), { recursive: true })
  writeFileSync(join(sessions, org, 'scheduled-tasks.json'), typeof body === 'string' ? body : JSON.stringify(body))
}

const fileOf = (tasks: unknown[], extra: Record<string, unknown> = {}) => ({
  scheduledTasks: tasks,
  recordedSkips: {},
  sundayAliasBoundaryStamped: true,
  dayFieldsOrBoundaryStamped: true,
  ...extra,
})

let cli = 0
/** A run session's desktop metadata: started at `startedAt` (epoch ms), its turn ended unless `over` says otherwise. */
function runSession(desktopId: string, taskId: string, startedAt: number, over: Record<string, unknown> = {}): void {
  mkdirSync(join(sessions, 'acct', 'org'), { recursive: true })
  writeFileSync(
    join(sessions, 'acct', 'org', `${desktopId}.json`),
    JSON.stringify({
      sessionId: desktopId,
      cliSessionId: `00000000-0000-4000-8000-${String(++cli).padStart(12, '0')}`,
      scheduledTaskId: taskId,
      createdAt: startedAt,
      latestUserFrameAt: startedAt + 1_000,
      lastTurnEdgeAt: startedAt + 60_000,
      postTurnSummary: { status_category: 'completed', status_detail: '', needs_action: '', summarizes_uuid: 'u' },
      isArchived: false,
      ...over,
    }),
  )
}

const iso = (ms: number) => new Date(ms).toISOString()

describe('claudeDesktopStanding read', () => {
  it('reads a task with its schedule, switch, next run and runs joined by scheduledTaskId, newest first', async () => {
    tasksFile(fileOf([task(), task({ id: 'other-task', displayName: 'Other' })]))
    const older = NOW - 2 * 86_400_000
    const newer = NOW - 86_400_000
    runSession('local_older', 'placeholder-task', older)
    runSession('local_newer', 'placeholder-task', newer)
    runSession('local_unrelated', 'not-a-listed-task', newer)
    // A session that is no task's run is not a run.
    runSession('local_plain', '', newer)

    const agents = await make().read()

    expect(agents.map((a) => a.key)).toEqual(['claude-desktop:placeholder-task', 'claude-desktop:other-task'])
    const [brief, other] = agents
    expect(brief).toEqual({
      key: 'claude-desktop:placeholder-task',
      provider: 'claude',
      source: 'claude-desktop',
      name: 'Placeholder brief',
      schedule: '30 6 * * 1-5',
      enabled: true,
      state: 'scheduled',
      lastRun: { id: 'local_newer', at: iso(newer), result: 'ok', opens: true },
      // Friday noon: the next weekday 6:30 is Monday's.
      nextRunAt: iso(new Date(2026, 11, 7, 6, 30).getTime()),
      runs: [
        { id: 'local_newer', at: iso(newer), result: 'ok', opens: true },
        { id: 'local_older', at: iso(older), result: 'ok', opens: true },
      ],
      opens: true,
      freshness: { kind: 'live' },
    })
    expect(other).toMatchObject({ name: 'Other', state: 'scheduled', lastRun: null, runs: [], opens: false })
  })

  it('reads tasks from every account and org folder', async () => {
    tasksFile(fileOf([task({ id: 'a' })]), join('acct1', 'org1'))
    tasksFile(fileOf([task({ id: 'b' })]), join('acct2', 'org2'))
    expect((await make().read()).map((a) => a.key).sort()).toEqual(['claude-desktop:a', 'claude-desktop:b'])
  })

  it('a run waiting on Chad makes the task need him; one whose turn is open makes it running', async () => {
    tasksFile(fileOf([task({ id: 'waits' }), task({ id: 'runs' })]))
    // Blocked by the app's summary, nothing typed since: waiting on Chad.
    runSession('local_waits', 'waits', NOW - 3_600_000, {
      postTurnSummary: { status_category: 'blocked', status_detail: '', needs_action: 'Placeholder ask', summarizes_uuid: 'u' },
    })
    runSession('local_runs', 'runs', NOW - 60_000, { lastTurnEdgeAt: undefined })
    const byKey = new Map((await make().read()).map((a) => [a.key, a]))
    expect(byKey.get('claude-desktop:waits')).toMatchObject({ state: 'needs-you', lastRun: { id: 'local_waits', result: 'needs-you' } })
    expect(byKey.get('claude-desktop:runs')).toMatchObject({ state: 'running', lastRun: { id: 'local_runs', result: 'running' } })
  })

  it('a paused task is paused with no next run; a failed latest run makes it failed', async () => {
    tasksFile(fileOf([task({ id: 'off', enabled: false }), task({ id: 'broke' })]))
    runSession('local_broke', 'broke', NOW - 60_000, {
      postTurnSummary: { status_category: 'failed', status_detail: '', needs_action: '', summarizes_uuid: 'u' },
    })
    const byKey = new Map((await make().read()).map((a) => [a.key, a]))
    expect(byKey.get('claude-desktop:off')).toMatchObject({ state: 'paused', enabled: false, nextRunAt: null })
    expect(byKey.get('claude-desktop:broke')).toMatchObject({ state: 'failed', lastRun: { result: 'failed' } })
  })

  it('lists the runs the app skipped among the runs, which do not open and do not set the state', async () => {
    const skippedAt = NOW - 3_600_000
    tasksFile(
      fileOf([task()], {
        recordedSkips: { 'placeholder-task': [{ at: skippedAt, reason: 'global_limit' }, { reason: 'no time' }], other: [{ at: NOW }] },
        recordedPlaceSkips: { 'placeholder-task': [{ at: skippedAt - 1, reason: 'folder' }] },
      }),
    )
    runSession('local_ran', 'placeholder-task', NOW - 86_400_000, {
      postTurnSummary: { status_category: 'failed', status_detail: '', needs_action: '', summarizes_uuid: 'u' },
    })
    const [agent] = await make().read()
    expect(agent!.runs).toEqual([
      { id: `skipped-${skippedAt}`, at: iso(skippedAt), result: 'skipped', opens: false },
      { id: `skipped-${skippedAt - 1}`, at: iso(skippedAt - 1), result: 'skipped', opens: false },
      { id: 'local_ran', at: iso(NOW - 86_400_000), result: 'failed', opens: true },
    ])
    expect(agent!.lastRun?.result).toBe('skipped')
    expect(agent!.state).toBe('failed')
  })

  it(`keeps at most ${STANDING_RUNS_MAX} runs, the newest`, async () => {
    tasksFile(fileOf([task()]))
    for (let i = 0; i < STANDING_RUNS_MAX + 3; i++) runSession(`local_run${i}`, 'placeholder-task', NOW - (i + 1) * 86_400_000)
    const [agent] = await make().read()
    expect(agent!.runs.map((r) => r.id)).toEqual(Array.from({ length: STANDING_RUNS_MAX }, (_, i) => `local_run${i}`))
  })

  it('a one-time task has no schedule and runs next at its fire time while that is ahead', async () => {
    const fireAt = NOW + 3_600_000
    tasksFile(fileOf([task({ id: 'once', cronExpression: undefined, fireAt }), task({ id: 'fired', cronExpression: undefined, fireAt: NOW - 1 })]))
    const byKey = new Map((await make().read()).map((a) => [a.key, a]))
    expect(byKey.get('claude-desktop:once')).toMatchObject({ schedule: null, nextRunAt: iso(fireAt) })
    expect(byKey.get('claude-desktop:fired')).toMatchObject({ schedule: null, nextRunAt: null })
  })

  it('a one-time task that has run is done once its fire time is behind it or it is off; not before it has run', async () => {
    tasksFile(
      fileOf([
        task({ id: 'ran', cronExpression: undefined, fireAt: NOW - 3_600_000 }),
        task({ id: 'ran-off', cronExpression: undefined, fireAt: NOW - 3_600_000, enabled: false }),
        task({ id: 'never-ran', cronExpression: undefined, fireAt: NOW - 3_600_000 }),
        task({ id: 'cron-ran' }),
      ]),
    )
    runSession('local_ran', 'ran', NOW - 3_600_000)
    runSession('local_ran_off', 'ran-off', NOW - 3_600_000)
    runSession('local_cron_ran', 'cron-ran', NOW - 3_600_000)
    const byKey = new Map((await make().read()).map((a) => [a.key, a]))
    expect(byKey.get('claude-desktop:ran')).toMatchObject({ state: 'done', nextRunAt: null, lastRun: { result: 'ok' } })
    expect(byKey.get('claude-desktop:ran-off')).toMatchObject({ state: 'done', nextRunAt: null })
    expect(byKey.get('claude-desktop:never-ran')).toMatchObject({ state: 'scheduled', lastRun: null })
    expect(byKey.get('claude-desktop:cron-ran')).toMatchObject({ state: 'scheduled' })
  })

  it('a task without a name is named by its id; one with a cron it cannot read has no next run', async () => {
    tasksFile(fileOf([task({ displayName: undefined, cronExpression: '@daily' })]))
    expect(await make().read()).toMatchObject([{ name: 'placeholder-task', schedule: '@daily', nextRunAt: null }])
  })

  it('is empty when the sessions folder is missing, or has no tasks file, or the file lists none', async () => {
    expect(await make().read()).toEqual([])
    mkdirSync(join(sessions, 'acct', 'org'), { recursive: true })
    runSession('local_x', 'placeholder-task', NOW)
    expect(await make().read()).toEqual([])
    tasksFile(fileOf([]))
    expect(await make().read()).toEqual([])
  })

  it.each([
    ['not JSON', '{"scheduledTasks": [', 'scheduled-tasks.json is not valid JSON'],
    ['no task list', { tasks: [] }, 'scheduled-tasks.json has no list of scheduled tasks'],
    ['a task without an id', fileOf([task({ id: undefined })]), 'a task in scheduled-tasks.json has no id'],
    ['a task without a schedule', fileOf([task({ cronExpression: undefined })]), 'a task in scheduled-tasks.json has no schedule'],
    ['a task without its switch', fileOf([task({ enabled: 'yes' })]), 'a task in scheduled-tasks.json does not say whether it is on'],
  ])('throws a sentence the tab can show for a file with %s', async (_, body, message) => {
    tasksFile(body)
    await expect(make().read()).rejects.toThrow(message)
  })

  it('throws when the sessions folder exists but cannot be read', async () => {
    mkdirSync(sessions)
    chmodSync(sessions, 0)
    try {
      await expect(make().read()).rejects.toThrow(`${sessions} could not be read`)
    } finally {
      chmodSync(sessions, 0o700)
    }
  })
})

describe("claudeDesktopStanding with the scan's app state", () => {
  /** A run session as the scan's app state holds it: ended, not waiting, unless `over` says otherwise. */
  const scanned = (desktopId: string, taskId: string, startedAt: number, over: Partial<AppState> = {}): AppState => ({
    title: null,
    desktopSessionId: desktopId,
    lastFocusedAt: null,
    awaitingPerson: false,
    cwd: null,
    archived: false,
    scheduledTaskId: taskId,
    scheduled: true,
    startedAt,
    turnOpen: false,
    summary: null,
    wrapUp: null,
    parentRef: null,
    ...over,
  })

  it("takes the runs from the scan's app state, not the desktop metadata, once a scan has read it", async () => {
    tasksFile(fileOf([task()]))
    // On disk the run has ended; the scan saw it held on a tool approval (folded in from Orbit's approval hook).
    runSession('local_held', 'placeholder-task', NOW - 3_600_000)
    let state: ClaudeAppState | null = null
    const reader = claudeDesktopStanding({ env, now: () => NOW, appState: () => state })
    // Before the first scan, the metadata is read here.
    expect(await reader.read()).toMatchObject([{ state: 'scheduled', lastRun: { id: 'local_held', result: 'ok' } }])
    state = scanOf([['cli-held', scanned('local_held', 'placeholder-task', NOW - 3_600_000, { awaitingPerson: true })]])
    expect(await reader.read()).toMatchObject([{ state: 'needs-you', lastRun: { id: 'local_held', result: 'needs-you' } }])
    expect(await reader.link('placeholder-task')).toBe('claude://code/continue?session=local_held')
    // A run only the scan knows is listed and opens; the metadata on disk is not read.
    state = scanOf([['cli-new', scanned('local_scanned', 'placeholder-task', NOW - 60_000)]])
    expect((await reader.read())[0]!.runs.map((r) => r.id)).toEqual(['local_scanned'])
    expect(await reader.link('placeholder-task', 'local_held')).toBeNull()
  })
  it('reads a run whose turn is open as running only while no app state says its host is gone', async () => {
    tasksFile(fileOf([task({ id: 'gone' }), task({ id: 'gone-failed' }), task({ id: 'live' }), task({ id: 'unknown' })]))
    const at = NOW - 60_000
    const state = scanOf([
      // Orbit quit (or the app did) mid-turn without waiting on Chad: the turn never ends on disk, and no process holds it.
      ['cli-gone', scanned('local_gone', 'gone', at, { turnOpen: true, hostRunning: false })],
      ['cli-gone-failed', scanned('local_gone_failed', 'gone-failed', at, { turnOpen: true, hostRunning: false, summary: { category: 'failed', needsAction: null, detail: null, turnRef: null } })],
      ['cli-live', scanned('local_live', 'live', at, { turnOpen: true, hostRunning: true })],
      ['cli-unknown', scanned('local_unknown', 'unknown', at, { turnOpen: true, hostRunning: null })],
    ])
    const reader = claudeDesktopStanding({ env, now: () => NOW, appState: () => state })
    const byKey = new Map((await reader.read()).map((a) => [a.key, a]))
    expect(byKey.get('claude-desktop:gone')).toMatchObject({ state: 'scheduled', lastRun: { result: 'ok' } })
    expect(byKey.get('claude-desktop:gone-failed')).toMatchObject({ state: 'failed', lastRun: { result: 'failed' } })
    expect(byKey.get('claude-desktop:live')).toMatchObject({ state: 'running', lastRun: { result: 'running' } })
    expect(byKey.get('claude-desktop:unknown')).toMatchObject({ state: 'running', lastRun: { result: 'running' } })
  })
})

describe('claudeDesktopStanding link', () => {
  it('opens a run, or the latest run, in the desktop app; null with no run or for another source', async () => {
    tasksFile(fileOf([task()]))
    runSession('local_older', 'placeholder-task', NOW - 2 * 86_400_000)
    runSession('local_newer', 'placeholder-task', NOW - 86_400_000)
    const reader = make()
    expect(await reader.link('placeholder-task', 'local_older')).toBe('claude://code/continue?session=local_older')
    expect(await reader.link('placeholder-task')).toBe('claude://code/continue?session=local_newer')
    expect(await reader.link('placeholder-task', 'local_not-its-run')).toBeNull()
    expect(await reader.link('placeholder-task', `skipped-${NOW}`)).toBeNull()
    expect(await reader.link('never-ran')).toBeNull()
  })
})

describe('parseTasksFile', () => {
  it('reads the real file shape, skipping skip entries without a time', () => {
    const parsed = parseTasksFile(JSON.stringify(fileOf([task()], { recordedSkips: { 'placeholder-task': [{ at: 5, reason: 'r' }, null] } })))
    expect(parsed.tasks).toEqual([{ id: 'placeholder-task', name: 'Placeholder brief', cron: '30 6 * * 1-5', fireAt: null, enabled: true }])
    expect(parsed.skips).toEqual(new Map([['placeholder-task', [5]]]))
  })
})

describe('nextCronFire', () => {
  /** Local time, so the cases read the same in any time zone. */
  const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi)
  // 2026-12-04 is a Friday.
  const FRIDAY_NOON = at(2026, 12, 4, 12, 0)

  it.each([
    ['every minute', '* * * * *', FRIDAY_NOON, at(2026, 12, 4, 12, 1)],
    ['later today', '30 18 * * *', FRIDAY_NOON, at(2026, 12, 4, 18, 30)],
    ['tomorrow, once today has passed', '30 6 * * *', FRIDAY_NOON, at(2026, 12, 5, 6, 30)],
    ['weekdays skip the weekend', '30 6 * * 1-5', FRIDAY_NOON, at(2026, 12, 7, 6, 30)],
    ['a weekday list', '0 9 * * 2,4', FRIDAY_NOON, at(2026, 12, 8, 9, 0)],
    ['Sunday as 7', '0 8 * * 7', FRIDAY_NOON, at(2026, 12, 6, 8, 0)],
    ['Sunday as 0', '0 8 * * 0', FRIDAY_NOON, at(2026, 12, 6, 8, 0)],
    ['a minute step', '*/15 * * * *', at(2026, 12, 4, 12, 7), at(2026, 12, 4, 12, 15)],
    ['a stepped range of hours', '0 8-18/4 * * *', FRIDAY_NOON, at(2026, 12, 4, 16, 0)],
    ['a value with a step runs to the end', '0 20/2 * * *', FRIDAY_NOON, at(2026, 12, 4, 20, 0)],
    ['a day of month', '0 0 1 * *', FRIDAY_NOON, at(2027, 1, 1, 0, 0)],
    ['a month and a day', '0 9 14 2 *', FRIDAY_NOON, at(2027, 2, 14, 9, 0)],
    ['day of month or weekday when both are set', '0 9 15 * 1', FRIDAY_NOON, at(2026, 12, 7, 9, 0)],
    ['a leap day', '0 0 29 2 *', FRIDAY_NOON, at(2028, 2, 29, 0, 0)],
    ['strictly after the given time', '0 12 * * *', FRIDAY_NOON, at(2026, 12, 5, 12, 0)],
    ['extra spaces', ' 0  9 * * * ', FRIDAY_NOON, at(2026, 12, 5, 9, 0)],
    ['day names', '0 9 * * MON-FRI', FRIDAY_NOON, at(2026, 12, 7, 9, 0)],
    ['a day name in any case', '0 9 * * fri', FRIDAY_NOON, at(2026, 12, 11, 9, 0)],
    ['a range to Sunday as 7', '0 8 * * 5-7', FRIDAY_NOON, at(2026, 12, 5, 8, 0)],
  ])('%s', (_, expression, after, expected) => {
    expect(nextCronFire(expression, after)).toEqual(expected)
  })

  it.each([
    ['a macro', '@daily'],
    ['six fields', '0 0 9 * * *'],
    ['four fields', '0 9 * *'],
    ['a day name that is not one', '0 9 * * FUNDAY'],
    ['a name in a field that takes none', '0 9 * JAN *'],
    ['a minute out of range', '60 * * * *'],
    ['a backwards range', '0 9 * * 5-1'],
    ['a zero step', '*/0 * * * *'],
    ['a question mark', '0 9 ? * *'],
    ['an empty list item', '0,,5 * * * *'],
    ['a day that never comes', '0 0 31 2 *'],
    ['nothing', ''],
  ])('null for %s', (_, expression) => {
    expect(nextCronFire(expression, FRIDAY_NOON)).toBeNull()
  })
})

describe('claudeCoworkStanding', () => {
  let cowork: string
  beforeEach(() => {
    cowork = join(root, 'local-agent-mode-sessions')
    env = { CLAUDE_DESKTOP_SESSIONS_DIR: sessions, CLAUDE_COWORK_SESSIONS_DIR: cowork }
  })
  const makeCowork = (appState?: () => Map<string, AppState> | null) => claudeCoworkStanding({ env, now: () => NOW, ...(appState ? { appState } : {}) })

  /** A Cowork task as Cowork writes it: the desktop app's fields without displayName, cwd or permissionMode. */
  const coworkTask = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'placeholder-task',
    cronExpression: '0 8 * * *',
    enabled: true,
    filePath: '/Users/placeholder/Documents/Claude/Scheduled/placeholder-task/SKILL.md',
    createdAt: 1_790_000_000_000,
    lastRunAt: '2026-12-04T08:01:00.000Z',
    userSelectedFolders: ['/Users/placeholder/fixture'],
    ...over,
  })

  function coworkTasks(tasks: unknown[]): void {
    mkdirSync(join(cowork, 'acct', 'org'), { recursive: true })
    writeFileSync(join(cowork, 'acct', 'org', 'scheduled-tasks.json'), JSON.stringify(fileOf(tasks)))
  }

  /** A Cowork session record that is a run of `taskId`, created at `createdAt`. */
  function coworkRun(id: string, taskId: string, createdAt: number): void {
    mkdirSync(join(cowork, 'acct', 'org'), { recursive: true })
    writeFileSync(
      join(cowork, 'acct', 'org', `${id}.json`),
      JSON.stringify({
        sessionId: id,
        cliSessionId: `00000000-0000-4000-8000-${String(++cli).padStart(12, '0')}`,
        title: 'Placeholder run',
        createdAt,
        isArchived: false,
        scheduledTaskId: taskId,
        sessionType: 'scheduled',
        userSelectedFolders: [],
      }),
    )
  }

  /** A run as a scan's app state holds it, ended and not waiting. */
  const scanned = (desktopSessionId: string, startedAt: number): AppState => ({
    title: null,
    desktopSessionId,
    lastFocusedAt: null,
    awaitingPerson: false,
    cwd: null,
    archived: false,
    scheduledTaskId: 'placeholder-task',
    scheduled: true,
    startedAt,
    turnOpen: false,
    summary: null,
    wrapUp: null,
    parentRef: null,
  })

  it("reads Cowork's tasks with their runs from Cowork's records, under its own source; a task opens Cowork's tasks, a run its session", async () => {
    coworkTasks([coworkTask(), coworkTask({ id: 'never-ran' })])
    const older = NOW - 2 * 86_400_000
    const newer = NOW - 86_400_000
    coworkRun('local_older', 'placeholder-task', older)
    coworkRun('local_newer', 'placeholder-task', newer)
    const reader = makeCowork()
    expect(reader.id).toBe('claude-cowork')
    const agents = await reader.read()
    expect(agents.map((a) => a.key)).toEqual(['claude-cowork:placeholder-task', 'claude-cowork:never-ran'])
    expect(agents[0]).toMatchObject({
      source: 'claude-cowork',
      provider: 'claude',
      name: 'placeholder-task',
      schedule: '0 8 * * *',
      state: 'scheduled',
      // Cowork records no run's outcome (no summary, no turn state): a run is never Done or Failed without one.
      runs: [
        { id: 'local_newer', at: iso(newer), result: 'unknown', opens: true },
        { id: 'local_older', at: iso(older), result: 'unknown', opens: true },
      ],
      opens: true,
    })
    expect(agents[1]).toMatchObject({ runs: [], opens: true })
    expect(await reader.link('placeholder-task', 'local_older')).toBe('claude://cowork/local_older')
    expect(await reader.link('placeholder-task')).toBe('claude://cowork/local_newer')
    expect(await reader.link('never-ran')).toBe('claude://cowork/tasks')
    expect(await reader.link('placeholder-task', 'local_gone')).toBeNull()
  })

  it("keeps the desktop app's and Cowork's runs apart when their task ids match, from the scan's app state too", async () => {
    tasksFile(fileOf([task()]))
    coworkTasks([coworkTask()])
    runSession('local_code', 'placeholder-task', NOW - 86_400_000)
    coworkRun('local_cowork', 'placeholder-task', NOW - 3_600_000)
    const runIds = async (reader: ReturnType<typeof makeCowork>) => (await reader.read())[0]!.runs.map((r) => r.id)
    expect(await runIds(make())).toEqual(['local_code'])
    expect(await runIds(makeCowork())).toEqual(['local_cowork'])

    const scan = scanOf([['ref-code', scanned('local_code_scan', NOW - 7_200_000)]], [['ref-cowork', scanned('local_cowork_scan', NOW - 3_600_000)]])
    expect(await runIds(claudeDesktopStanding({ env, now: () => NOW, appState: () => scan }))).toEqual(['local_code_scan'])
    expect(await runIds(makeCowork(() => scan))).toEqual(['local_cowork_scan'])
  })

  it('no Cowork folder is no agents', async () => {
    expect(await makeCowork().read()).toEqual([])
  })
})
