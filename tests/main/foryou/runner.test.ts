// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOR_YOU_PROMPT_VERSION, FOR_YOU_SYSTEM_PROMPT, promptVersion } from '../../../src/main/foryou/prompt'
import { ForYouRunner } from '../../../src/main/foryou/runner'
import { isRecorded } from '../../../src/main/attachments'
import { readForYouSettings } from '../../../src/main/foryou/settings'
import { dbPath, forYouHome } from '../../../src/main/paths'
import type { NormalizedEvent, ProviderAdapter, RunConfig } from '../../../src/main/providers/types'
import { openDb } from '../../../src/main/store/db'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { recordScreen, recordSend } from '../../../src/main/store/taskGroups'
import { upsertExternalSession } from '../../../src/main/store/external'
import { closeChecksOfDoneSessions, createTodo, setSessionDone } from '../../../src/main/store/todos'
import { AGENT_PREFERRED_KEY, ONBOARDED_KEY, ONBOARDING_PENDING_KEY, type DetectedAgents } from '../../../src/shared/agents'
import { FOR_YOU_DEFAULTS, FOR_YOU_MODE_KEY, FOR_YOU_MODEL_KEY, FOR_YOU_PROVIDER_KEY, isForYouProvider } from '../../../src/shared/foryou'
import { HOUSEKEEPING_KEY } from '../../../src/shared/housekeeping'
import { setDiscovered } from '../../../src/shared/models'
import type { Provider } from '../../../src/shared/types'
import type { UserMessage } from '../../../src/shared/attachments'

const EMPTY = '{"reply":null,"ops":[]}'

/** A provider adapter that records every call and answers each turn as told; it never starts a CLI. */
class FakeAdapter implements ProviderAdapter {
  starts: { cfg: RunConfig; message: string }[] = []
  resumes: (RunConfig & { nativeRef: string })[] = []
  sends: { runId: string; text: string; images: UserMessage['images'] }[] = []
  startImages: UserMessage['images'][] = []
  stops: string[] = []
  archived: string[] = []
  /** Turns waiting for an answer, oldest first. */
  turns: { runId: string; text: string }[] = []
  /** The reply each new turn gets at once; null holds it until reply() or fail(). */
  auto: string | null = EMPTY
  resumeError: Error | null = null
  archiveError: Error | null = null
  private cbs: ((runId: string, e: NormalizedEvent) => void)[] = []
  private threads = 0
  archive?: (nativeRef: string) => Promise<void>

  constructor(readonly provider: Provider, archives = false) {
    if (archives)
      this.archive = async (ref) => {
        this.archived.push(ref)
        if (this.archiveGate) await this.archiveGate
        if (this.archiveError) throw this.archiveError
      }
  }

  /**
   * Runs after the thread exists and run.started was said, before the first turn starts, like Codex's start (thread/start,
   * then turn/start): a throw fails start with the thread left behind, a slow promise makes start outlive the batch.
   */
  startGate: ((runId: string) => Promise<void>) | null = null
  /** Held open until it settles: send after its turn began, resume, stop and archive. */
  sendGate: Promise<void> | null = null
  resumeGate: Promise<void> | null = null
  stopGate: Promise<void> | null = null
  archiveGate: Promise<void> | null = null

  async start(cfg: RunConfig, { text: message, images }: UserMessage) {
    this.starts.push({ cfg, message })
    this.startImages.push(images)
    const nativeRef = `${this.provider}-thread-${++this.threads}`
    this.emit(cfg.runId, { type: 'run.started', nativeRef })
    if (this.startGate) await this.startGate(cfg.runId)
    this.turn(cfg.runId, message)
    return { nativeRef }
  }
  async send(runId: string, { text, images }: UserMessage) {
    this.sends.push({ runId, text, images })
    this.turn(runId, text)
    if (this.sendGate) await this.sendGate
  }
  async resume(cfg: RunConfig & { nativeRef: string }) {
    this.resumes.push(cfg)
    if (this.resumeGate) await this.resumeGate
    if (this.resumeError) throw this.resumeError
  }
  async interrupt() {}
  async answer() {}
  async stop(runId: string) {
    this.stops.push(runId)
    // A stopped run says nothing more.
    this.turns = this.turns.filter((t) => t.runId !== runId)
    if (this.stopGate) await this.stopGate
  }
  onEvent(cb: (runId: string, e: NormalizedEvent) => void) {
    this.cbs.push(cb)
    return () => void (this.cbs = this.cbs.filter((c) => c !== cb))
  }
  async readHistory() {
    return null
  }

  /** Answers the oldest waiting turn with this text. */
  reply(text: string = EMPTY) {
    const turn = this.turns.shift()
    if (!turn) throw new Error('no turn waiting')
    this.emit(turn.runId, { type: 'message', role: 'assistant', text, final: true })
    this.emit(turn.runId, { type: 'turn.completed' })
  }
  /** The oldest waiting turn says something, not yet its reply. */
  say(text: string) {
    this.emit(this.turns[0]!.runId, { type: 'message', role: 'assistant', text, final: false })
  }
  /** Fails the oldest waiting turn. */
  fail(message: string) {
    const turn = this.turns.shift()
    if (!turn) throw new Error('no turn waiting')
    this.emit(turn.runId, { type: 'run.failed', message })
  }
  /** Every message the session got, first messages included. */
  get messages(): string[] {
    return [...this.starts.map((s) => s.message), ...this.sends.map((s) => s.text)]
  }

  private turn(runId: string, text: string) {
    this.turns.push({ runId, text })
    if (this.auto !== null) {
      const reply = this.auto
      queueMicrotask(() => this.reply(reply))
    }
  }
  emit(runId: string, e: NormalizedEvent) {
    for (const cb of this.cbs) cb(runId, e)
  }
}

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let gemini: FakeAdapter
let detected: DetectedAgents | null
let runner: ForYouRunner | null
let changes: number
let statuses: number
let idles: number
let logged: string[]
let window: boolean

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 10, 30, 12, 0, 0))
  root = mkdtempSync(join(tmpdir(), 'orbit-foryou-runner-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex', true)
  gemini = new FakeAdapter('gemini')
  // Setup is done: every agent installed and Claude picked. The setup tests below undo this.
  detected = { claude: 'installed', codex: 'installed', gemini: 'installed', copilot: 'missing' }
  setSetting(db, AGENT_PREFERRED_KEY, 'claude')
  runner = null
  changes = 0
  statuses = 0
  idles = 0
  logged = []
  window = true
})
afterEach(() => {
  runner?.dispose()
  vi.useRealTimers()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

function start(): ForYouRunner {
  runner = new ForYouRunner(db, {
    adapters: { claude, codex, gemini },
    agents: () => detected,
    hasWindow: () => window,
    onChange: () => void changes++,
    onStatus: () => void statuses++,
    onIdle: () => void idles++,
    log: (message) => void logged.push(message),
  })
  runner.start()
  return runner
}

let inputs = 0
/** Queues turn endings the way the queue does; returns their ids in queue order. */
function queue(n: number): string[] {
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    const id = `input-${++inputs}`
    db.prepare(
      `INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, final_text, app_summary, wrap_up, queued_at, consumed_at)
       VALUES (?, 'claude', '00000000-0000-4000-8000-00000000cc01', ?, 'Placeholder session', '/placeholder', ?, NULL, NULL, ?, NULL)`,
    ).run(id, String(inputs).padStart(16, '0'), `Placeholder answer ${inputs}`, Date.now() + inputs)
    ids.push(id)
  }
  return ids
}

const queued = (): string[] => (db.prepare('SELECT id FROM todo_inputs WHERE consumed_at IS NULL ORDER BY queued_at').all() as { id: string }[]).map((r) => r.id)
const sessions = () => db.prepare('SELECT provider, model, native_ref FROM for_you_session ORDER BY started_at, rowid').all() as { provider: string; model: string; native_ref: string }[]
const retired = (): string[] => (db.prepare('SELECT native_ref FROM for_you_session WHERE retired_at IS NOT NULL ORDER BY rowid').all() as { native_ref: string }[]).map((r) => r.native_ref)
/** Sessions recorded as out of their provider's app list. */
const archivedRows = (): string[] => (db.prepare('SELECT native_ref FROM for_you_session WHERE archived_at IS NOT NULL ORDER BY rowid').all() as { native_ref: string }[]).map((r) => r.native_ref)
/** A session an earlier launch retired, still in its provider's app list (its archive failed then). */
const leftover = (provider: string, nativeRef: string) =>
  db
    .prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run(provider, provider === 'codex' ? 'gpt-6.1-terra' : 'claude-haiku-5-5', nativeRef, Date.now() - 3_600_000, Date.now() - 1_800_000)
const never = new Promise<void>(() => {})
/** The turn ending ids a batch message carried. */
const batchIds = (message: string): string[] => {
  const json = message.slice(message.lastIndexOf('{"open"'))
  return (JSON.parse(json) as { turnEndings: { id: string }[] }).turnEndings.map((t) => t.id)
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('ForYouRunner', () => {
  it.each(['installed', 'missing'] as const)('keeps Tasks queued when the preferred Copilot is %s', async (copilot) => {
    detected = { ...detected!, copilot }
    setSetting(db, AGENT_PREFERRED_KEY, 'copilot')
    const tasks = start()
    const ids = queue(10)
    await tick(15_000)
    expect(await tasks.flushNow()).toBe(false)
    await expect(tasks.tell('Review my list')).rejects.toThrow(/Choose a Tasks provider/)
    expect(queued()).toEqual(ids)
    expect(sessions()).toEqual([])
    expect([...claude.messages, ...codex.messages, ...gemini.messages]).toEqual([])

    setSetting(db, FOR_YOU_PROVIDER_KEY, 'claude')
    expect(await tasks.flushNow()).toBe(true)
    expect(claude.starts).toHaveLength(1)
    expect(queued()).toEqual([])
  })

  it('sends when 10 are queued', async () => {
    start()
    queue(9)
    await tick(15_000)
    expect(claude.messages).toHaveLength(0)

    const ids = queue(1)
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    const { cfg, message } = claude.starts[0]!
    expect(cfg).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low', tools: 'none', folder: forYouHome() })
    // The one tool-less config names no extra folders, so no adapter has to drop them (RunConfig.extraFolders).
    expect(cfg).not.toHaveProperty('extraFolders')
    expect(cfg.runId).toMatch(/^for-you:[0-9a-f-]{36}$/)
    expect(message.startsWith(FOR_YOU_SYSTEM_PROMPT)).toBe(true)
    expect(batchIds(message)).toHaveLength(10)
    expect(batchIds(message).at(-1)).toBe(ids[0])
    expect(queued()).toEqual([])
    expect(sessions()).toEqual([{ provider: 'claude', model: 'claude-haiku-5-5', native_ref: 'claude-thread-1' }])
  })

  it('on a model that takes no effort, starts with none', async () => {
    setDiscovered({ claude: [{ id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [] }] })
    setSetting(db, FOR_YOU_MODEL_KEY, 'claude-haiku-4-5-20251001')
    start()
    queue(10)
    await tick(15_000)
    expect(claude.starts[0]!.cfg.model).toBe('claude-haiku-4-5-20251001')
    expect(claude.starts[0]!.cfg.effort).toBeUndefined()
  })

  it("feeds the batch the screened-out tasks and, on a sent session's turn ending, the todos it was sent for", async () => {
    const sent = createTodo(db, { text: 'Fix the retry', by: 'for_you', origin: 'session' })
    db.prepare("INSERT INTO runs (id, instruction, provider, native_ref, status, started_at) VALUES ('rn', 'Placeholder', 'claude', '00000000-0000-4000-8000-00000000cc01', 'idle', 1)").run()
    recordSend(db, sent.id, 'sent', 'rn', null)
    const vague = createTodo(db, { text: 'Look into it', by: 'for_you', origin: 'session' })
    recordScreen(db, vague.id, { text: 'Look into it', verdict: 'needs_detail', reason: 'No file or outcome named', rewrite: null, backend: 'claude', model: 'haiku' })
    start()
    const [fromSent] = queue(1)
    const input = db.prepare(
      `INSERT INTO todo_inputs (id, provider, native_ref, turn_key, session_title, folder, final_text, app_summary, wrap_up, queued_at, consumed_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 'Other answer', NULL, NULL, ?, NULL)`,
    )
    input.run('input-other', 'codex', 'unrelated-ref', 'k', Date.now() + 100)
    // A second turn ending of the sent session carries its todos too.
    input.run('input-again', 'claude', '00000000-0000-4000-8000-00000000cc01', 'k2', Date.now() + 200)
    await tick(125_000)
    expect(claude.messages).toHaveLength(1)
    const message = claude.messages[0]!
    const batch = JSON.parse(message.slice(message.lastIndexOf('{"open"'))) as { screenedOut: unknown[]; turnEndings: Record<string, unknown>[] }
    expect(batch.screenedOut).toEqual([{ text: 'Look into it', verdict: 'needs_detail', reason: 'No file or outcome named' }])
    expect(batch.turnEndings.map((t) => [t.id, t.forTasks])).toEqual([
      [fromSent, [sent.id]],
      ['input-other', undefined],
      ['input-again', [sent.id]],
    ])
  })

  it('sends 2 minutes after the last batch when at least one is queued', async () => {
    start()
    const [first] = queue(1)
    await tick(110_000)
    expect(claude.messages).toHaveLength(0)
    await tick(15_000)
    expect(claude.messages).toHaveLength(1)
    expect(batchIds(claude.messages[0]!)).toEqual([first])

    // The window restarts at that batch: one more waits its own 2 minutes.
    queue(1)
    await tick(100_000)
    expect(claude.messages).toHaveLength(1)
    await tick(30_000)
    expect(claude.messages).toHaveLength(2)
    expect(claude.sends).toHaveLength(1)
  })

  it('sends nothing while no window is open', async () => {
    window = false
    start()
    queue(12)
    await tick(300_000)
    expect(claude.messages).toHaveLength(0)
    window = true
    await tick(15_000)
    expect(claude.messages).toHaveLength(1)
  })

  it('one batch in flight at a time', async () => {
    claude.auto = null
    start()
    queue(10)
    await tick(15_000)
    queue(10)
    await tick(300_000 / 6)
    expect(claude.messages).toHaveLength(1)
    expect(claude.turns).toHaveLength(1)

    claude.reply()
    await tick(0)
    // The next batch goes out once the first applied, never alongside it.
    expect(claude.messages).toHaveLength(2)
    expect(claude.turns).toHaveLength(1)
  })

  it('drains a backlog in batches of 10', async () => {
    const ids = queue(40)
    start()
    await tick(15_000)
    expect(claude.messages).toHaveLength(4)
    expect(claude.messages.map(batchIds)).toEqual([ids.slice(0, 10), ids.slice(10, 20), ids.slice(20, 30), ids.slice(30, 40)])
    expect(queued()).toEqual([])
  })

  it('consumes nothing until its batch applies', async () => {
    claude.auto = null
    const ids = queue(10)
    start()
    await tick(15_000)
    expect(queued()).toEqual(ids)
    claude.reply(JSON.stringify({ reply: null, ops: [{ op: 'add', text: 'Check the rollout', kind: 'check', due: null, from: ids[0] }] }))
    await tick(0)
    expect(queued()).toEqual([])
    const todo = db.prepare('SELECT text, origin, created_by FROM todos').get() as { text: string; origin: string; created_by: string }
    expect(todo).toEqual({ text: 'Check the rollout', origin: 'session', created_by: 'for_you' })
    expect(changes).toBe(1)
    // Rows are consumed, never deleted: an accepted suggestion looks up its source later.
    expect((db.prepare('SELECT count(*) AS n FROM todo_inputs').get() as { n: number }).n).toBe(10)
  })

  it('a check the batch adds for a session marked done while its turn waited closes after the batch, as the mark closes it', async () => {
    const session = upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cc01', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1,
    }).id
    claude.auto = null
    const ids = queue(10)
    setSessionDone(db, { type: 'outside', id: session }, true)
    start()
    await tick(15_000)
    claude.reply(JSON.stringify({ reply: null, ops: [{ op: 'add', text: 'Check the rollout', kind: 'check', due: null, from: ids[0] }] }))
    await tick(0)
    const row = db.prepare("SELECT t.state, e.why FROM todos t JOIN todo_events e ON e.todo_id = t.id AND e.kind = 'closed'").get() as { state: string; why: string }
    expect(row).toEqual({ state: 'done', why: 'session marked done' })
    expect(changes).toBe(1)
  })

  it('a done-session close that fails after the batch committed is logged; the batch and a Tell still succeed, and the sweep closes it later', async () => {
    const session = upsertExternalSession(db, {
      provider: 'claude', nativeRef: '00000000-0000-4000-8000-00000000cc01', folder: null, title: null, firstMessage: 'Placeholder', lastActivityAt: 1,
    }).id
    claude.auto = null
    const ids = queue(10)
    setSessionDone(db, { type: 'outside', id: session }, true)
    db.exec(`CREATE TRIGGER no_mark_close BEFORE INSERT ON todo_events WHEN NEW.why = 'session marked done' BEGIN SELECT RAISE(ABORT, 'disk gone'); END`)
    start()
    await tick(15_000)
    claude.reply(JSON.stringify({ reply: null, ops: [{ op: 'add', text: 'Check the rollout', kind: 'check', due: null, from: ids[0] }] }))
    await tick(0)
    const check = () => db.prepare("SELECT id, state FROM todos WHERE text = 'Check the rollout'").get() as { id: string; state: string }
    // The batch committed: its add stands, its turn endings are consumed, and the windows are told.
    expect(check().state).toBe('open')
    expect(queued()).toEqual([])
    expect(changes).toBe(1)
    expect(logged).toEqual([expect.stringMatching(/^\[orbit\] .*disk gone/)])
    // A Tell whose close takes effect resolves with its reply though the close after it fails again.
    const mine = createTodo(db, { text: 'Placeholder manual item', by: 'chad', origin: 'manual' }).id
    claude.auto = JSON.stringify({ reply: 'Closed it.', ops: [{ op: 'close', id: mine, why: 'Chad asked' }] })
    await expect(runner!.tell('close the manual item')).resolves.toEqual({ reply: 'Closed it.' })
    expect(changes).toBe(2)
    expect(logged.filter((m) => m.includes('batch failed'))).toEqual([])
    // The sweep's backstop closes it once the write works again.
    db.exec('DROP TRIGGER no_mark_close')
    expect(closeChecksOfDoneSessions(db)).toBe(1)
    expect(check().state).toBe('done')
  })

  it('a timeout keeps the items queued', async () => {
    // An established session (its first batch replied), so the timeout is not a session that never answered.
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    claude.auto = null
    const ids = queue(10)
    await tick(15_000)
    expect(claude.messages).toHaveLength(2)
    // No window for a while, so nothing retries before the items are checked.
    window = false
    await tick(60_000)
    expect(queued()).toEqual(ids)
    expect(runner!.status()).toEqual({ paused: null })
    // The timed-out run is stopped; the next batch resumes the same session under a new run id.
    expect(claude.stops).toEqual([claude.starts[0]!.cfg.runId])
    claude.auto = EMPTY
    window = true
    await tick(15_000)
    expect(claude.resumes).toHaveLength(1)
    expect(claude.resumes[0]).toMatchObject({ nativeRef: 'claude-thread-1', tools: 'none' })
    expect(claude.resumes[0]).not.toHaveProperty('extraFolders')
    expect(claude.resumes[0]!.runId).not.toBe(claude.starts[0]!.cfg.runId)
    expect(queued()).toEqual([])
  })

  it('a reply that is not JSON fails the batch and keeps its items', async () => {
    claude.auto = 'I could not decide.'
    const ids = queue(10)
    start()
    await tick(15_000)
    expect(claude.messages).toHaveLength(1)
    expect(queued()).toEqual(ids)
  })

  it('three failures pause until resume', async () => {
    claude.auto = null
    const ids = queue(10)
    start()
    for (let i = 1; i <= 3; i++) {
      await tick(15_000)
      expect(claude.turns).toHaveLength(1)
      claude.fail(`model overloaded ${i}`)
      await tick(0)
    }
    expect(runner!.status().paused).toContain('model overloaded 3')
    expect(queued()).toEqual(ids)

    const sent = claude.messages.length
    await tick(600_000)
    expect(claude.messages).toHaveLength(sent)

    claude.auto = EMPTY
    runner!.resume()
    await tick(0)
    expect(runner!.status()).toEqual({ paused: null })
    expect(claude.messages).toHaveLength(sent + 1)
    expect(queued()).toEqual([])
  })

  it('pausing and resuming tell onStatus, not onChange: the list did not change', async () => {
    claude.auto = null
    queue(10)
    start()
    for (let i = 1; i <= 3; i++) {
      await tick(15_000)
      claude.fail(`model overloaded ${i}`)
      await tick(0)
      expect(statuses).toBe(i === 3 ? 1 : 0)
    }
    expect(changes).toBe(0)
    claude.auto = EMPTY
    runner!.resume()
    expect(statuses).toBe(2)
    // A resume with nothing paused says nothing.
    await tick(0)
    runner!.resume()
    expect(statuses).toBe(2)
  })

  it('a success resets the failure count', async () => {
    claude.auto = null
    start()
    for (const outcome of ['fail', 'fail', 'ok', 'fail', 'fail']) {
      queue(10)
      await tick(15_000)
      if (outcome === 'fail') claude.fail('flaky')
      else claude.reply()
      await tick(0)
    }
    expect(runner!.status()).toEqual({ paused: null })
  })

  it('a setting change rotates after the batch in flight', async () => {
    claude.auto = null
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)

    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    claude.reply()
    await tick(0)
    // The batch in flight finished on the old session.
    expect(queued()).toEqual([])
    expect(codex.starts).toHaveLength(0)

    queue(10)
    await tick(15_000)
    expect(claude.stops).toEqual([claude.starts[0]!.cfg.runId])
    expect(codex.starts).toHaveLength(1)
    expect(codex.starts[0]!.cfg).toMatchObject({ model: 'gpt-6.1-terra', tools: 'none' })
    expect(codex.starts[0]!.cfg.effort).toBeUndefined()
    expect(sessions().map((s) => s.provider)).toEqual(['claude', 'codex'])

    // A model change on the same provider rotates too.
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-astra')
    queue(10)
    await tick(15_000)
    expect(codex.starts).toHaveLength(2)
    expect(codex.starts[1]!.cfg.model).toBe('gpt-6.2-astra')
    expect(codex.archived).toEqual(['codex-thread-1'])
  })

  it('the first batch after midnight rotates, and a retired Codex thread is archived', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    vi.setSystemTime(new Date(2026, 10, 30, 23, 50, 0))
    queue(10)
    start()
    await tick(15_000)
    expect(codex.starts).toHaveLength(1)

    queue(10)
    await tick(15_000)
    // Same day: the session continues.
    expect(codex.starts).toHaveLength(1)
    expect(codex.sends).toHaveLength(1)

    vi.setSystemTime(new Date(2026, 11, 1, 0, 1, 0))
    queue(10)
    await tick(15_000)
    expect(codex.starts).toHaveLength(2)
    expect(codex.archived).toEqual(['codex-thread-1'])
    expect(sessions().map((s) => s.native_ref)).toEqual(['codex-thread-1', 'codex-thread-2'])
  })

  it('a stored session from an earlier day is retired at the first batch, never resumed', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at) VALUES (?, ?, ?, ?)').run('codex', 'gpt-6.1-terra', 'codex-old', new Date(2026, 10, 29, 23, 0, 0).getTime())
    queue(10)
    start()
    await tick(15_000)
    expect(codex.resumes).toHaveLength(0)
    expect(retired()).toEqual(['codex-old'])
    expect(codex.archived).toEqual(['codex-old'])
    expect(codex.starts).toHaveLength(1)
    expect(queued()).toEqual([])
  })

  it('a rotation records the archived thread, so no later launch archives it again', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(15_000)
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-astra')
    queue(10)
    await tick(15_000)
    expect(codex.archived).toEqual(['codex-thread-1'])
    expect(archivedRows()).toEqual(['codex-thread-1'])

    // The next launch's first batch finds nothing left to archive.
    runner!.dispose()
    queue(10)
    start()
    await tick(15_000)
    expect(codex.archived).toEqual(['codex-thread-1'])
  })

  it('a failed archive is not recorded, and the next launch retries it at its first batch', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(15_000)
    codex.archiveError = new Error('codex app-server did not respond to thread/archive within 30 s')
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-astra')
    queue(10)
    await tick(15_000)
    expect(retired()).toEqual(['codex-thread-1'])
    expect(codex.archived).toEqual(['codex-thread-1'])
    expect(archivedRows()).toEqual([])

    // Later batches in the same launch do not retry: one launch spends at most one try per thread.
    queue(10)
    await tick(15_000)
    expect(codex.archived).toEqual(['codex-thread-1'])

    codex.archiveError = null
    runner!.dispose()
    queue(10)
    start()
    await tick(15_000)
    expect(codex.archived).toEqual(['codex-thread-1', 'codex-thread-1'])
    expect(archivedRows()).toEqual(['codex-thread-1'])
  })

  it("an earlier launch's leftover Codex threads are archived at the first batch, without holding it up", async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    leftover('codex', 'codex-left-1')
    leftover('claude', 'claude-left')
    leftover('codex', 'codex-left-2')
    codex.archiveGate = never
    queue(10)
    start()
    await tick(15_000)
    // The batch went out while the first leftover's archive still waits on a provider that never answers.
    expect(codex.starts).toHaveLength(1)
    expect(queued()).toEqual([])
    expect(codex.archived).toEqual(['codex-left-1'])

    // Each archive waits at most the runner's timeout, then the next leftover is tried; Claude has no list to tidy.
    codex.archiveGate = null
    await tick(60_000)
    expect(codex.archived).toEqual(['codex-left-1', 'codex-left-2'])
    expect(archivedRows()).toEqual(['codex-left-2'])
  })

  it('a retired Claude session is left as is', async () => {
    queue(10)
    start()
    await tick(15_000)
    vi.setSystemTime(new Date(2026, 11, 1, 0, 1, 0))
    queue(10)
    await tick(15_000)
    expect(claude.starts).toHaveLength(2)
    expect(sessions().map((s) => s.native_ref)).toEqual(['claude-thread-1', 'claude-thread-2'])
  })

  it('the fresh session is seeded with the open list and the last 20 events', async () => {
    for (let i = 1; i <= 25; i++) createTodo(db, { text: `Placeholder follow-up ${i}`, by: 'chad', origin: 'manual' })
    queue(10)
    start()
    await tick(15_000)
    const message = claude.starts[0]!.message
    expect(message).toContain('Placeholder follow-up 25')
    expect(message).toContain('Placeholder follow-up 1"')
    const seed = JSON.parse(message.slice(message.indexOf('{"recentEvents"'), message.indexOf('\n', message.indexOf('{"recentEvents"')))) as {
      recentEvents: { todo: string }[]
    }
    expect(seed.recentEvents).toHaveLength(20)
    expect(seed.recentEvents.at(-1)!.todo).toBe('Placeholder follow-up 25')
  })

  it('tell sends at once and its ops count as Chad\'s', async () => {
    const id = createTodo(db, { text: 'Placeholder manual item', by: 'chad', origin: 'manual' }).id
    setSetting(db, FOR_YOU_MODE_KEY, 'suggests')
    queue(3)
    claude.auto = JSON.stringify({ reply: 'Done, closed it.', ops: [{ op: 'close', id, why: 'Chad asked' }] })
    start()

    const result = await runner!.tell('close the manual item')
    expect(result).toEqual({ reply: 'Done, closed it.' })
    expect(claude.messages).toHaveLength(1)
    const sent = JSON.parse(claude.messages[0]!.slice(claude.messages[0]!.lastIndexOf('{"fromChad"'))) as Record<string, unknown>
    expect(sent['fromChad']).toBe('close the manual item')
    expect(sent).not.toHaveProperty('turnEndings')
    // Chad's request applies even in Suggests only mode and on a manual todo; queued items wait their own batch.
    expect((db.prepare('SELECT state FROM todos WHERE id = ?').get(id) as { state: string }).state).toBe('done')
    expect((db.prepare('SELECT count(*) AS n FROM todo_suggestions').get() as { n: number }).n).toBe(0)
    expect(queued()).toHaveLength(3)
    expect(changes).toBe(1)
  })

  it('tell waits for the batch in flight', async () => {
    claude.auto = null
    queue(10)
    start()
    await tick(15_000)
    const told = runner!.tell('anything new?')
    await tick(0)
    expect(claude.messages).toHaveLength(1)
    claude.reply()
    await tick(0)
    expect(claude.messages).toHaveLength(2)
    claude.reply('{"reply":"Nothing new.","ops":[]}')
    await expect(told).resolves.toEqual({ reply: 'Nothing new.' })
  })

  it('tell passes its saved images to the adapter: to start on a fresh session, then to send on the live one', async () => {
    const shot = { mediaType: 'image/png', path: '/orbit-test/attachments/shot.png' } as const
    const log = { mediaType: 'text/plain', name: 'run.log', path: '/orbit-test/attachments/run.log' } as const
    start()
    await runner!.tell('look at this', [shot])
    expect(claude.startImages).toEqual([[shot]])
    await runner!.tell('and this', [log])
    expect(claude.sends.map((s) => s.images)).toEqual([[log]])
    await runner!.tell('no files')
    expect(claude.sends.at(-1)!.images).toEqual([])
  })

  it('marks a tell that failed after its message went out as sent (its files stay), and one refused before as not', async () => {
    claude.auto = 'not json'
    start()
    const afterSend = await runner!.tell('hello', [{ mediaType: 'image/png', path: '/orbit-test/attachments/a.png' }]).catch((e: unknown) => e)
    expect(afterSend).toBeInstanceOf(Error)
    expect(isRecorded(afterSend)).toBe(true)
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const before = await runner!.tell('hello').catch((e: unknown) => e)
    expect((before as Error).message).toBe('Tasks is off')
    expect(isRecorded(before)).toBe(false)
  })

  it('a tell that fails says why', async () => {
    claude.auto = 'not json'
    start()
    await expect(runner!.tell('hello')).rejects.toThrow(/JSON/)
  })

  it('a session that cannot be resumed rotates to a fresh one seeded with the open list', async () => {
    createTodo(db, { text: 'Placeholder open item', by: 'chad', origin: 'manual' })
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    claude.resumeError = new Error('No conversation found')
    queue(10)
    start()
    await tick(15_000)
    expect(claude.resumes.map((r) => r.nativeRef)).toEqual(['claude-old'])
    expect(claude.starts).toHaveLength(1)
    const message = claude.starts[0]!.message
    expect(message.startsWith(FOR_YOU_SYSTEM_PROMPT)).toBe(true)
    expect(message).toContain('Placeholder open item')
    expect(queued()).toEqual([])
    expect(sessions().map((s) => s.native_ref)).toEqual(['claude-old', 'claude-thread-1'])
  })

  it('the prompt version is a hash of the system prompt, so any change to the prompt is a new version', () => {
    expect(FOR_YOU_PROMPT_VERSION).toBe(promptVersion(FOR_YOU_SYSTEM_PROMPT))
    expect(promptVersion(`${FOR_YOU_SYSTEM_PROMPT} `)).not.toBe(FOR_YOU_PROMPT_VERSION)
  })

  it.each([null, promptVersion('An older Tasks prompt')])('a stored session seeded with prompt version %s is retired before the next exchange and a fresh one seeded', async (version) => {
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, version)
    queue(10)
    start()
    await tick(15_000)
    expect(claude.resumes).toHaveLength(0)
    expect(retired()).toEqual(['claude-old'])
    expect(claude.starts).toHaveLength(1)
    expect(claude.starts[0]!.message.startsWith(FOR_YOU_SYSTEM_PROMPT)).toBe(true)
    expect(db.prepare('SELECT prompt_version FROM for_you_session WHERE native_ref = ?').get('claude-thread-1')).toEqual({ prompt_version: FOR_YOU_PROMPT_VERSION })
  })

  it('lists a task that never had a kind (made before kinds) as kind null in the open list it sends', async () => {
    const old = createTodo(db, { text: 'Made before kinds', by: 'for_you', origin: 'session' }).id
    db.prepare('UPDATE todos SET kind_at = NULL WHERE id = ?').run(old)
    const fresh = createTodo(db, { text: 'Made since kinds', by: 'for_you', origin: 'session' }).id
    queue(10)
    start()
    await tick(15_000)
    const message = claude.starts[0]!.message
    const batch = JSON.parse(message.slice(message.lastIndexOf('\n\n') + 2)) as { open: { id: string; kind: string | null }[] }
    expect(Object.fromEntries(batch.open.map((t) => [t.id, t.kind]))).toEqual({ [old]: null, [fresh]: 'yours' })
  })

  it('resumes the stored session after a restart', async () => {
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    queue(10)
    start()
    await tick(15_000)
    expect(claude.resumes[0]).toMatchObject({ nativeRef: 'claude-old', model: 'claude-haiku-5-5', effort: 'low', tools: 'none', folder: forYouHome() })
    expect(claude.starts).toHaveLength(0)
    expect(claude.sends).toHaveLength(1)
    expect(claude.sends[0]!.runId).toBe(claude.resumes[0]!.runId)
  })

  it('mode off queues and sends nothing', async () => {
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const ids = queue(12)
    start()
    await tick(600_000)
    expect(claude.messages).toHaveLength(0)
    expect(codex.messages).toHaveLength(0)
    expect(queued()).toEqual(ids)
    await expect(runner!.tell('hello')).rejects.toThrow(/off/)
  })

  it('a start that fails after creating its thread leaves it recorded and retired', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    codex.startGate = async () => {
      codex.startGate = null
      throw new Error('turn/start timed out after 30 s')
    }
    const ids = queue(10)
    start()
    await tick(15_000)
    expect(sessions().map((s) => s.native_ref)).toEqual(['codex-thread-1'])
    expect(retired()).toEqual(['codex-thread-1'])
    expect(codex.archived).toEqual(['codex-thread-1'])
    expect(queued()).toEqual(ids)

    // The next batch starts a fresh session instead of resuming the retired thread.
    await tick(10_000)
    expect(codex.resumes).toHaveLength(0)
    expect(codex.starts).toHaveLength(2)
    expect(queued()).toEqual([])
  })

  it('a start that comes back after the batch gave up is stopped and retired, never made live', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    let finishFirst!: () => void
    codex.startGate = () => {
      codex.startGate = null
      return new Promise<void>((resolve) => (finishFirst = resolve))
    }
    queue(10)
    start()
    await tick(10_000)
    const late = codex.starts[0]!.cfg.runId
    window = false
    await tick(60_000)
    expect(queued()).toHaveLength(10)

    // A later batch starts another session meanwhile.
    window = true
    await tick(10_000)
    expect(codex.starts).toHaveLength(2)
    const current = codex.starts[1]!.cfg.runId
    expect(queued()).toEqual([])

    finishFirst()
    await tick(0)
    expect(codex.stops).toContain(late)
    expect(retired()).toEqual(['codex-thread-1'])
    expect(codex.archived).toEqual(['codex-thread-1'])

    queue(10)
    await tick(10_000)
    expect(codex.sends.map((s) => s.runId)).toEqual([current])
    expect(retired()).toEqual(['codex-thread-1'])
  })

  it('a send that hangs after its reply fails the batch and stops the run', async () => {
    queue(10)
    start()
    await tick(10_000)
    const live = claude.starts[0]!.cfg.runId
    claude.sendGate = never
    const ids = queue(10)
    await tick(10_000)
    expect(claude.sends).toHaveLength(1)
    window = false
    await tick(60_000)
    expect(queued()).toEqual(ids)
    expect(claude.stops).toEqual([live])
    claude.sendGate = null
    window = true
    await tick(10_000)
    expect(claude.resumes).toHaveLength(1)
    expect(queued()).toEqual([])
  })

  it('a resumed session whose first turn fails before it says anything is retired, and the next batch starts fresh', async () => {
    // The real Claude adapter's resume only spawns --resume; a missing conversation shows up as the turn failing.
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    claude.auto = null
    queue(10)
    start()
    await tick(10_000)
    expect(claude.resumes.map((r) => r.nativeRef)).toEqual(['claude-old'])
    claude.fail('No conversation found with session ID: claude-old')
    await tick(0)
    expect(retired()).toEqual(['claude-old'])

    claude.auto = EMPTY
    await tick(10_000)
    expect(claude.resumes).toHaveLength(1)
    expect(claude.starts).toHaveLength(1)
    expect(queued()).toEqual([])
    expect(runner!.status()).toEqual({ paused: null })
  })

  it('a resumed session that fails after saying something is kept', async () => {
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    claude.auto = null
    queue(10)
    start()
    await tick(10_000)
    claude.say('Looking at the turn endings')
    claude.fail('overloaded')
    await tick(0)
    expect(retired()).toEqual([])
    claude.auto = EMPTY
    await tick(10_000)
    expect(claude.resumes.map((r) => r.nativeRef)).toEqual(['claude-old', 'claude-old'])
    expect(claude.starts).toHaveLength(0)
  })

  it('a resume that never answers is given up on and a fresh session starts', async () => {
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    let finish!: () => void
    claude.resumeGate = new Promise<void>((resolve) => (finish = resolve))
    queue(10)
    start()
    await tick(10_000 + 60_000)
    expect(retired()).toEqual(['claude-old'])
    expect(claude.starts).toHaveLength(1)
    expect(queued()).toEqual([])

    // When it comes back late, its run is stopped and never used.
    const late = claude.resumes[0]!.runId
    finish()
    await tick(0)
    expect(claude.stops.filter((r) => r === late)).toHaveLength(2)
    queue(10)
    await tick(10_000)
    expect(claude.sends.map((x) => x.runId)).toEqual([claude.starts[0]!.cfg.runId])
  })

  it('a stop or an archive that never answers does not hold up the next batch', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(10_000)
    codex.stopGate = never
    codex.archiveGate = never
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-astra')
    queue(10)
    // Rotation stops the run and archives the thread; each waits at most the runner's timeout.
    await tick(10_000 + 2 * 60_000)
    expect(codex.archived).toEqual(['codex-thread-1'])
    expect(codex.starts).toHaveLength(2)
    expect(queued()).toEqual([])
  })

  it('a live run that fails between batches is resumed by the next batch', async () => {
    queue(10)
    start()
    await tick(10_000)
    const live = claude.starts[0]!.cfg.runId
    claude.emit(live, { type: 'run.failed', message: 'claude exited (code 1)' })
    queue(10)
    await tick(10_000)
    expect(claude.resumes.map((r) => r.nativeRef)).toEqual(['claude-thread-1'])
    expect(claude.sends.map((x) => x.runId)).toEqual([claude.resumes[0]!.runId])
    expect(runner!.status()).toEqual({ paused: null })
    expect(queued()).toEqual([])
  })

  it('a runner disposed while resuming sends nothing', async () => {
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at, prompt_version) VALUES (?, ?, ?, ?, ?)').run('claude', 'claude-haiku-5-5', 'claude-old', Date.now() - 60_000, FOR_YOU_PROMPT_VERSION)
    let finish!: () => void
    claude.resumeGate = new Promise<void>((resolve) => (finish = resolve))
    queue(10)
    start()
    await tick(10_000)
    runner!.dispose()
    finish()
    await tick(0)
    expect(claude.sends).toHaveLength(0)
    expect(claude.starts).toHaveLength(0)
  })

  it('flushNow sends one batch at once, before its window, and says whether it applied', async () => {
    const ids = queue(12)
    start()
    await expect(runner!.flushNow()).resolves.toBe(true)
    expect(claude.messages.map(batchIds)).toEqual([ids.slice(0, 10)])
    claude.auto = 'not json'
    await expect(runner!.flushNow()).resolves.toBe(false)
    expect(queued()).toEqual(ids.slice(10))
  })

  it('retireCurrent waits for the batch in flight, then stops, retires and archives the current session', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    codex.auto = null
    queue(10)
    start()
    const flushed = runner!.flushNow()
    await tick(0)
    const retiring = runner!.retireCurrent()
    await tick(0)
    expect(retired()).toEqual([])
    codex.reply()
    await expect(flushed).resolves.toBe(true)
    await retiring
    expect(codex.stops).toEqual([codex.starts[0]!.cfg.runId])
    expect(retired()).toEqual(['codex-thread-1'])
    expect(codex.archived).toEqual(['codex-thread-1'])
  })

  it('counts the batch in flight, and says when none is left', async () => {
    claude.auto = null
    start()
    expect(runner!.activeCount()).toBe(0)
    queue(10)
    await tick(15_000)
    expect(runner!.activeCount()).toBe(1)
    expect(idles).toBe(0)
    claude.reply()
    await tick(0)
    expect(runner!.activeCount()).toBe(0)
    expect(idles).toBe(1)
  })

  it('dispose stops the batch in flight itself, without retiring its session', async () => {
    claude.auto = null
    queue(10)
    start()
    await tick(15_000)
    const runId = claude.starts[0]!.cfg.runId
    runner!.dispose()
    expect(claude.stops).toEqual([runId])
    await tick(0)
    expect(claude.stops).toEqual([runId])
    expect(retired()).toEqual([])
    expect(sessions()).toEqual([{ provider: 'claude', model: 'claude-haiku-5-5', native_ref: 'claude-thread-1' }])
  })

  it('dispose stops the session held between batches', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(15_000)
    expect(codex.stops).toEqual([])
    runner!.dispose()
    expect(codex.stops).toEqual([codex.starts[0]!.cfg.runId])
    expect(retired()).toEqual([])
  })

  it('a start still on its way at dispose is stopped again when it comes back', async () => {
    let finish!: () => void
    const gate = new Promise<void>((resolve) => (finish = resolve))
    claude.startGate = () => gate
    queue(10)
    start()
    await tick(15_000)
    const runId = claude.starts[0]!.cfg.runId
    runner!.dispose()
    expect(claude.stops).toEqual([runId])
    finish()
    await tick(0)
    expect(claude.stops).toEqual([runId, runId])
    expect(retired()).toEqual([])
  })

  it('dispose resolves once its stops finished, and gives up after its bound so a quit is never held', async () => {
    claude.auto = null
    queue(10)
    start()
    await tick(15_000)
    let release!: () => void
    claude.stopGate = new Promise<void>((r) => (release = r))
    let done = false
    const disposing = runner!.dispose(2000).then(() => (done = true))
    await tick(0)
    expect(claude.stops).toHaveLength(1)
    expect(done).toBe(false)
    release()
    await tick(0)
    expect(done).toBe(true)
    await disposing

    // A stop that never settles is waited on only up to the bound.
    claude.stopGate = new Promise<void>(() => {})
    runner = null
    queue(10)
    start()
    await tick(15_000)
    let bounded = false
    void runner!.dispose(2000).then(() => (bounded = true))
    await tick(1999)
    expect(bounded).toBe(false)
    await tick(1)
    expect(bounded).toBe(true)
  })

  it('dispose stops the timer', async () => {
    start()
    runner!.dispose()
    queue(10)
    await tick(600_000)
    expect(claude.messages).toHaveLength(0)
  })
})

describe('ForYouRunner before setup has an agent', () => {
  beforeEach(() => db.prepare('DELETE FROM settings WHERE key = ?').run(AGENT_PREFERRED_KEY))

  const nothingSent = () => [claude, codex, gemini].every((a) => a.starts.length + a.sends.length + a.resumes.length === 0)

  for (const [label, d] of [
    ['before detection finishes', null],
    ['while two agents wait on the choice', { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }],
    ['with no agent installed', { claude: 'missing', codex: 'missing', gemini: 'missing', copilot: 'missing' }],
  ] as const) {
    it(`${label}, sends nothing, pins no provider, and keeps every turn ending queued`, async () => {
      detected = d
      const ids = queue(10)
      start()
      await tick(15_000)
      expect(await runner!.flushNow()).toBe(false)
      await expect(runner!.tell('Add a follow-up')).rejects.toThrow(/waits for setup/)
      expect(nothingSent()).toBe(true)
      expect(queued()).toEqual(ids)
      expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBeNull()
      expect(runner!.status().paused).toBeNull()
    })
  }

  it('sends once the choice is made, without a restart', async () => {
    detected = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    queue(10)
    start()
    await tick(15_000)
    expect(nothingSent()).toBe(true)
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    await tick(15_000)
    expect(codex.starts).toHaveLength(1)
    expect(queued()).toEqual([])
  })

  // Undecidable for setup, so no page: Tasks runs on what preferredAgent gives, as the other defaults do.
  for (const [label, d, on] of [
    ['an installed one', { claude: 'installed', codex: 'unknown', gemini: 'missing', copilot: 'missing' }, 'claude'],
    ['the unknown one, provisionally, when none is installed', { claude: 'missing', codex: 'unknown', gemini: 'missing', copilot: 'missing' }, 'codex'],
  ] as const) {
    it(`while an agent is still unknown (setup not shown), sends on the preferred agent: ${label}`, async () => {
      detected = d
      queue(10)
      start()
      await tick(15_000)
      expect({ claude, codex, gemini }[on].starts).toHaveLength(1)
      expect(queued()).toEqual([])
    })
  }

  it('with exactly one agent installed (setup picks it silently), sends on it', async () => {
    detected = { claude: 'missing', codex: 'missing', gemini: 'installed', copilot: 'missing' }
    queue(10)
    start()
    await tick(15_000)
    expect(gemini.starts).toHaveLength(1)
  })

  it('keeps Tasks queued while first-run defaults are being reviewed, even with a provider selected', async () => {
    detected = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    setSetting(db, ONBOARDING_PENDING_KEY, '1')
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    const ids = queue(10)
    start()
    await tick(15_000)
    expect(nothingSent()).toBe(true)
    expect(queued()).toEqual(ids)

    setSetting(db, ONBOARDED_KEY, '1')
    await tick(15_000)
    expect(codex.starts).toHaveLength(1)
    expect(queued()).toEqual([])
  })

  it('a Tasks provider Chad stored runs whatever setup says, once detection has finished', async () => {
    detected = null
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(15_000)
    // Before detection a stored provider since uninstalled would still read as current: nothing is sent yet.
    expect(nothingSent()).toBe(true)
    detected = { claude: 'installed', codex: 'installed', gemini: 'missing', copilot: 'missing' }
    await tick(15_000)
    expect(codex.starts).toHaveLength(1)
  })

  it('at a relaunch before detection, a stored provider since uninstalled does not retire the session it moved to', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    detected = { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    // Relaunch: a batch comes due before the login-shell lookups finish.
    runner!.dispose()
    detected = null
    queue(10)
    start()
    await tick(15_000)
    expect(retired()).toEqual([])
    expect(codex.starts).toHaveLength(0)
    detected = { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }
    await tick(15_000)
    // The Tasks session on Claude carries on; nothing was retired for a Codex start.
    expect(retired()).toEqual([])
    expect(codex.starts).toHaveLength(0)
    expect(queued()).toEqual([])
  })

  it("on a provisional agent (a lookup still unresolved) pins no provider, so the choice setup makes later moves Tasks", async () => {
    detected = { claude: 'installed', codex: 'unknown', gemini: 'missing', copilot: 'missing' }
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBeNull()
  })

  it('a session started on a provisional agent is pinned once setup settles on that same agent', async () => {
    detected = { claude: 'installed', codex: 'unknown', gemini: 'missing', copilot: 'missing' }
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBeNull()
    // Codex turns out missing: Claude is the one agent, so setup auto-picks it and the preferred agent is settled.
    detected = { claude: 'installed', codex: 'missing', gemini: 'missing', copilot: 'missing' }
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    queue(10)
    await tick(15_000)
    expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBe('claude')
    // A later change of the preferred agent no longer moves it.
    setSetting(db, AGENT_PREFERRED_KEY, 'gemini')
    detected = { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }
    queue(10)
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    expect(gemini.starts).toHaveLength(0)
  })

  it('tell() in the first seconds after launch waits for detection instead of failing', async () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'claude')
    detected = null
    let finish!: () => void
    const done = new Promise<void>((r) => (finish = r))
    runner = new ForYouRunner(db, {
      adapters: { claude, codex, gemini },
      agents: () => detected,
      detected: () => done,
      hasWindow: () => window,
      onChange: () => void changes++,
      onStatus: () => void statuses++,
      log: () => {},
    })
    runner.start()
    let settled = false
    const told = runner.tell('Add a follow-up').finally(() => (settled = true))
    await tick(1_000)
    expect(settled).toBe(false)
    expect(claude.starts).toHaveLength(0)
    detected = { claude: 'installed', codex: 'installed', gemini: 'installed', copilot: 'missing' }
    finish()
    await told
    expect(claude.starts).toHaveLength(1)
  })
})

describe('readForYouSettings', () => {
  it('the first-run provider follows the preferred agent, then stays on the one it first ran on', async () => {
    expect(readForYouSettings(db)).toEqual({ mode: 'edits', provider: 'claude', model: 'claude-haiku-5-5' })
    // Housekeeping no longer decides Tasks' provider.
    setSetting(db, HOUSEKEEPING_KEY, 'codex')
    expect(readForYouSettings(db).provider).toBe('claude')
    setSetting(db, AGENT_PREFERRED_KEY, 'codex')
    expect(readForYouSettings(db)).toEqual({ mode: 'edits', provider: 'codex', model: 'gpt-6.1-terra' })

    // The provider it first ran on is kept; a later change of the preferred agent does not move it.
    queue(10)
    start()
    await tick(15_000)
    expect(codex.starts).toHaveLength(1)
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    expect(readForYouSettings(db).provider).toBe('codex')
  })

  it('a stored choice wins, and a model of another provider reads as the default', () => {
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    setSetting(db, FOR_YOU_MODEL_KEY, 'claude-sonnet-5-5')
    setSetting(db, FOR_YOU_MODE_KEY, 'suggests')
    expect(readForYouSettings(db)).toEqual({ mode: 'suggests', provider: 'codex', model: 'gpt-6.1-terra' })
    setSetting(db, FOR_YOU_MODEL_KEY, 'gpt-6.2-sol')
    expect(readForYouSettings(db).model).toBe('gpt-6.2-sol')
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'nonsense')
    setSetting(db, FOR_YOU_MODE_KEY, 'nonsense')
    expect(readForYouSettings(db)).toMatchObject({ mode: 'edits', provider: 'claude' })
  })

  it("a stored 'gemini' provider runs Tasks on Gemini", async () => {
    expect(isForYouProvider('gemini')).toBe(true)
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'gemini')
    expect(readForYouSettings(db)).toEqual({ mode: 'edits', provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
    queue(10)
    start()
    await tick(15_000)
    expect(gemini.starts).toHaveLength(1)
    // Tool-less, on Tasks' Gemini model at its lowest effort.
    expect(gemini.starts[0]!.cfg).toMatchObject({ tools: 'none', model: 'gemini-4-hydrogen', effort: 'low', permissionProfile: 'auto' })
    expect(claude.starts).toHaveLength(0)
    expect(sessions().map((s) => s.provider)).toEqual(['gemini'])
  })

  it('a stored provider found missing runs on the preferred agent and keeps its stored value', async () => {
    detected = { claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'missing' }
    setSetting(db, AGENT_PREFERRED_KEY, 'claude')
    setSetting(db, FOR_YOU_PROVIDER_KEY, 'codex')
    queue(10)
    start()
    await tick(15_000)
    expect(claude.starts).toHaveLength(1)
    expect(codex.starts).toHaveLength(0)
    expect(getSetting(db, FOR_YOU_PROVIDER_KEY)).toBe('codex')
  })
})
