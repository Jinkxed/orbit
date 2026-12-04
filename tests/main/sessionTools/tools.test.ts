// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sessionLink } from '../../../src/main/deepLink'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { looseRunRows } from '../../../src/main/outside/file'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { type SessionsDeps, startSession } from '../../../src/main/sessions'
import { listSideSessions, MAX_LIVE_SIDE_SESSIONS, REPLY_CHARS, liveUnder, sessionToolHandlers, topOf } from '../../../src/main/sessionTools/tools'
import { openDb } from '../../../src/main/store/db'
import { jobsText, setOwnRecord, upsertExternalSession } from '../../../src/main/store/external'
import { appendEvent, fileLooseRun, getRun, openPending } from '../../../src/main/store/runs'
import { createGoal } from '../../../src/main/store/goals'
import { StoppedBeforeSendError } from '../../../src/main/providers/types'
import { RunSupervisor } from '../../../src/main/supervisor'
import { DEFAULT_MODEL, defaultEffort, supportsFast } from '../../../src/shared/models'
import { PARENT_NOT_STARTED } from '../../../src/shared/thread'
import { autoAllowsEdit } from '../../../src/main/providers/gemini/autoAllow'
import { codexPermissions } from '../../../src/main/providers/codex/adapter'
import { buildClaudeArgs } from '../../../src/main/providers/claude/args'
import type { BackgroundJob, Provider, Run } from '../../../src/shared/types'

let root: string
let folder: string
let db: DatabaseSync
let adapters: Record<Provider, FakeAdapter>
let deps: SessionsDeps
let start: (runId: string, args: Record<string, unknown>) => Promise<string>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-tools-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(dbPath())
  adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini') }
  const sup = new RunSupervisor(db, adapters, () => {})
  deps = { db, supervisor: sup, sources: [], home: root, now: () => Date.now(), log: () => {}, folderChecks: macOSBlocks(async () => {}) }
  start = sessionToolHandlers(deps).start
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A goal-less run Orbit started (as the board's composer does), its turn running. */
async function session(over: Record<string, unknown> = {}): Promise<Run> {
  return startSession(deps, {
    provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: false, folder, permissionProfile: 'auto', text: 'Placeholder parent ask', ...over,
  })
}

const parentRefOf = (id: string) => (db.prepare('SELECT parent_ref FROM runs WHERE id = ?').get(id) as { parent_ref: string | null }).parent_ref
const newestRun = () => getRun(db, (db.prepare('SELECT id FROM runs ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id)!
const runCount = () => (db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number }).n
const setStatus = (id: string, status: Run['status']) => db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
/** How many side sessions run on the card `run` is on. */
const live = (run: Run) => liveUnder(db, topOf(db, run))

describe('start_side_session', () => {
  it('starts a side session under the calling run, on its settings and permissions, with only the prompt, and links it', async () => {
    const parent = await session({ permissionProfile: 'full', fast: true })
    const text = await start(parent.id, { prompt: 'Fix the flaky login test' })
    const child = newestRun()
    expect(child.id).not.toBe(parent.id)
    expect(parentRefOf(child.id)).toBe(`claude:${parent.nativeRef}`)
    expect(child).toMatchObject({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: true, folder, permissionProfile: 'full' })
    expect(adapters.claude.callsOf('start').at(-1)).toMatchObject({ firstMessage: 'Fix the flaky login test' })
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).toMatchObject({ sessionTools: true })
    expect(adapters.claude.callsOf('start').at(-1)!.cfg.forkFrom).toBeUndefined()
    expect(text).toContain(sessionLink('claude', child.nativeRef!))
    expect(text).toMatch(/^Started side session ".+" on claude \(claude-opus-5-5\)/)
    // The board folds it under the caller's card.
    expect(looseRunRows(db, root, []).find((r) => r.id === child.id)!.parentId).toBe(parent.id)
  })

  it('an auto parent never starts a full child: the profile is the parent\'s, whatever the agent passes', async () => {
    const parent = await session({ permissionProfile: 'auto' })
    await start(parent.id, { prompt: 'x', permissionProfile: 'full' })
    expect(newestRun().permissionProfile).toBe('auto')
  })

  it('another provider or model is picked from the parent\'s as the + button does', async () => {
    const parent = await session({ fast: true, effort: 'low' })
    await start(parent.id, { prompt: 'Review this with Codex', provider: 'codex' })
    const codexModel = DEFAULT_MODEL.codex.model
    expect(newestRun()).toMatchObject({ provider: 'codex', model: codexModel, effort: defaultEffort(codexModel), fast: supportsFast(codexModel) })
    expect(parentRefOf(newestRun().id)).toBe(`claude:${parent.nativeRef}`)
    // Within its provider the effort carries over to a model that takes it; fast only to one that offers it.
    await start(parent.id, { prompt: 'x', model: 'claude-sonnet-5-5' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'low', fast: supportsFast('claude-sonnet-5-5') })
  })

  it('refuses bad arguments with why, starting nothing', async () => {
    const parent = await session()
    const before = runCount()
    await expect(start(parent.id, {})).rejects.toThrow(/prompt is required/)
    await expect(start(parent.id, { prompt: '   ' })).rejects.toThrow(/prompt is required/)
    await expect(start(parent.id, { prompt: 'x', provider: 'openai' })).rejects.toThrow(/provider must be one of/)
    await expect(start(parent.id, { prompt: 'x', provider: 'codex', model: 'claude-opus-5-5' })).rejects.toThrow('claude-opus-5-5 is not a codex model Orbit knows')
    await expect(start(parent.id, { prompt: 'x', folder: 'relative/path' })).rejects.toThrow(/absolute path/)
    await expect(start(parent.id, { prompt: 'x', folder: join(folder, 'missing') })).rejects.toThrow(/is not a folder that exists/)
    await expect(start('no-such-run', { prompt: 'x' })).rejects.toThrow(/no record of this session/)
    expect(runCount()).toBe(before)
  })

  it('a side session that fails to start is reported as failed, with its reason', async () => {
    const parent = await session()
    adapters.claude.startError = new Error('claude not found on PATH')
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(/did not start: .*claude not found on PATH/)
  })

  it('a side session a Stop kept from getting its task is reported as such: nothing reached it', async () => {
    const parent = await session()
    adapters.claude.startError = new StoppedBeforeSendError()
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow('The side session was stopped before its task was sent, so nothing reached it')
  })

  it('a side session that got its task and was stopped at once is reported as started, with the Stop', async () => {
    const parent = await session()
    for (const left of [{ status: 'starting' }, { status: 'running', stopping: true }, { status: 'interrupted' }] as const) {
      // The supervisor as it answers once its task was sent, while (or after) Chad's Stop settles the new run.
      const settling = Object.create(deps.supervisor) as RunSupervisor
      settling.startRun = async (...a: Parameters<RunSupervisor['startRun']>) => ({ ...(await deps.supervisor.startRun(...a)), ...left })
      const startWhileStopping = sessionToolHandlers({ ...deps, supervisor: settling }).start
      await expect(startWhileStopping(parent.id, { prompt: 'x' }), JSON.stringify(left)).resolves.toMatch(
        /^Started side session .* A Stop was made on it as it started; check list_side_sessions for where it stands\.$/,
      )
    }
    // An ordinary start says nothing of a Stop.
    await expect(start(parent.id, { prompt: 'x' })).resolves.not.toMatch(/A Stop was made/)
  })

  it('a goal\'s run is told its side session shows as a card of its own', async () => {
    const parent = await session()
    fileLooseRun(db, parent.id, createGoal(db, { title: 'Placeholder goal', icon: 'target', color: 'fg-data-blue' }).id)
    await expect(start(parent.id, { prompt: 'x' })).resolves.toMatch(/shows on Orbit's board as a card of its own/)
    const loose = await session()
    await expect(start(loose.id, { prompt: 'x' })).resolves.toMatch(/shows under this session in Orbit/)
  })
})

describe('the folder a side session works in', () => {
  it('an auto parent may name its own folder or one inside it, and the side session works in it as checked (its real path)', async () => {
    const parent = await session()
    const inside = join(folder, 'packages', 'api')
    mkdirSync(inside, { recursive: true })
    symlinkSync(inside, join(folder, 'api-link'))
    await start(parent.id, { prompt: 'x', folder: inside })
    expect(newestRun().folder).toBe(realpathSync(inside))
    await start(parent.id, { prompt: 'x', folder: join(folder, 'api-link') })
    expect(newestRun().folder).toBe(realpathSync(inside))
    await start(parent.id, { prompt: 'x', folder })
    expect(newestRun().folder).toBe(realpathSync(folder))
  })

  it('an auto parent may not name a folder outside its own, even through a symlink inside it, starting nothing', async () => {
    const parent = await session()
    const outside = join(root, 'elsewhere')
    mkdirSync(outside)
    symlinkSync(outside, join(folder, 'link'))
    const before = runCount()
    await expect(start(parent.id, { prompt: 'x', folder: outside })).rejects.toThrow(/can work only in this session's folder/)
    await expect(start(parent.id, { prompt: 'x', folder: join(folder, 'link') })).rejects.toThrow(/can work only in this session's folder/)
    // A sibling whose name starts with the parent folder's is outside it, not a prefix match.
    mkdirSync(`${folder}-sibling`)
    await expect(start(parent.id, { prompt: 'x', folder: `${folder}-sibling` })).rejects.toThrow(/can work only in this session's folder/)
    expect(runCount()).toBe(before)
  })

  it('an auto parent may not place a side session in a protected location inside its folder (edits there ask the user)', async () => {
    const parent = await session()
    const before = runCount()
    // .github, .config and Library start protected sequences (.github/workflows, .config/git, Library/LaunchAgents):
    // rooted there, the rest of the sequence would be all a path holds, and would not match.
    for (const protectedDir of [
      join(folder, '.git'),
      join(folder, '.git', 'hooks'),
      join(folder, '.github', 'workflows'),
      join(folder, '.claude'),
      join(folder, '.github'),
      join(folder, 'sub', '.config'),
      join(folder, 'Library'),
    ]) {
      mkdirSync(protectedDir, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: protectedDir }), protectedDir).rejects.toThrow(/is, or leads into, a protected location/)
    }
    expect(runCount()).toBe(before)
    // Ordinary folders beside them still go, one named like a protected file (.profile) or file prefix (.envoy) too:
    // file-name rules are for files.
    for (const ordinary of [join(folder, '.github', 'docs'), join(folder, '.envoy'), join(folder, '.profile')]) {
      mkdirSync(ordinary, { recursive: true })
      await expect(start(parent.id, { prompt: 'x', folder: ordinary }), ordinary).resolves.toMatch(/^Started side session/)
    }
  })

  it('says so when the parent\'s own folder is gone, not that the named one is missing', async () => {
    const parent = await session()
    const other = join(root, 'other')
    mkdirSync(other)
    rmSync(folder, { recursive: true })
    await expect(start(parent.id, { prompt: 'x', folder: other })).rejects.toThrow(/This session's own folder .* is gone/)
  })

  it('a full parent may name any folder', async () => {
    const parent = await session({ permissionProfile: 'full' })
    const outside = join(root, 'elsewhere')
    mkdirSync(outside)
    await start(parent.id, { prompt: 'x', folder: outside })
    expect(newestRun()).toMatchObject({ folder: outside, permissionProfile: 'full' })
  })
})

describe('the confinement facts the provider rule rests on (AUTO_REACH: Antigravity < Codex < Claude)', () => {
  it('Antigravity\'s auto asks before any command; only in-folder edits go through', async () => {
    expect(await autoAllowsEdit(folder, { name: 'run_command', rawInput: { CommandLine: 'ls' } })).toBe(false)
  })

  it('Codex\'s auto runs commands without asking, inside its workspace-write sandbox', () => {
    expect(codexPermissions('auto', {})).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  })

  it('Claude\'s auto runs them in its auto mode, with no sandbox', () => {
    const args = buildClaudeArgs({ runId: 'r', folder, model: 'claude-opus-5-5', permissionProfile: 'auto', nativeRef: 'sess-1' }, { resume: false }, {})
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto')
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).not.toHaveProperty('sandbox')
  })
})

describe('the provider a side session runs on', () => {
  const MODEL: Record<Provider, string> = { claude: 'claude-opus-5-5', codex: DEFAULT_MODEL.codex.model, gemini: DEFAULT_MODEL.gemini.model }
  const parentOn = (provider: Provider, permissionProfile = 'auto') => session({ provider, model: MODEL[provider], effort: null, permissionProfile })

  it('under auto, a side session runs only on a provider confined at least as much as its parent\'s, starting nothing otherwise', async () => {
    const allowed: Record<Provider, Provider[]> = { claude: ['claude', 'codex', 'gemini'], codex: ['codex', 'gemini'], gemini: ['gemini'] }
    for (const from of ['claude', 'codex', 'gemini'] as const) {
      const parent = await parentOn(from)
      for (const to of ['claude', 'codex', 'gemini'] as const) {
        const before = runCount()
        const started = start(parent.id, { prompt: 'x', provider: to })
        if (allowed[from].includes(to)) {
          await expect(started, `${from} -> ${to}`).resolves.toMatch(/^Started side session/)
          expect(newestRun().provider).toBe(to)
        } else {
          await expect(started, `${from} -> ${to}`).rejects.toThrow(/would run with fewer limits than this session has/)
          expect(runCount()).toBe(before)
        }
      }
    }
  })

  it('a model named without a provider runs on that model\'s provider', async () => {
    const parent = await parentOn('claude')
    await start(parent.id, { prompt: 'x', model: DEFAULT_MODEL.codex.model })
    expect(newestRun()).toMatchObject({ provider: 'codex', model: DEFAULT_MODEL.codex.model })
    // And is still held to the parent's confinement.
    const codexParent = await parentOn('codex')
    await expect(start(codexParent.id, { prompt: 'x', model: 'claude-opus-5-5' })).rejects.toThrow(/would run with fewer limits/)
  })

  it('runs get the session tools only while the supervisor is told they are served, asked again for each run', async () => {
    let served = false
    const sup = new RunSupervisor(db, adapters, () => {}, {}, { sessionTools: () => served })
    const startOne = () => startSession({ ...deps, supervisor: sup }, { provider: 'claude', model: 'claude-opus-5-5', effort: null, fast: false, folder, permissionProfile: 'auto', text: 'x' })
    await startOne()
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).not.toHaveProperty('sessionTools')
    served = true
    await startOne()
    expect(adapters.claude.callsOf('start').at(-1)!.cfg).toMatchObject({ sessionTools: true })
  })

  it('a parent on a model Orbit no longer lists starts its side session on its provider\'s default model', async () => {
    const parent = await session()
    db.prepare('UPDATE runs SET model = ? WHERE id = ?').run('claude-retired-1', parent.id)
    await start(parent.id, { prompt: 'x' })
    expect(newestRun()).toMatchObject({ provider: 'claude', model: DEFAULT_MODEL.claude.model })
  })

  it('a full parent may start a side session on any provider', async () => {
    const parent = await parentOn('gemini', 'full')
    await start(parent.id, { prompt: 'x', provider: 'claude' })
    expect(newestRun()).toMatchObject({ provider: 'claude', permissionProfile: 'full' })
  })
})

describe('the live side session cap', () => {
  it(`refuses the ${MAX_LIVE_SIDE_SESSIONS + 1}th running side session on a card, counting every depth, and allows one once another finishes`, async () => {
    const top = await session()
    const children: Run[] = []
    for (let i = 0; i < 4; i++) {
      await start(top.id, { prompt: `child ${i}` })
      children.push(newestRun())
    }
    // Grandchildren started by a child count toward the same card.
    for (let i = 0; i < MAX_LIVE_SIDE_SESSIONS - 4; i++) await start(children[0]!.id, { prompt: `grandchild ${i}` })
    const grandchild = newestRun()
    expect(live(top)).toBe(MAX_LIVE_SIDE_SESSIONS)
    expect(topOf(db, grandchild)).toBe(`claude:${top.nativeRef}`)
    expect(live(grandchild)).toBe(MAX_LIVE_SIDE_SESSIONS)
    await expect(start(grandchild.id, { prompt: 'one too many' })).rejects.toThrow(`already has ${MAX_LIVE_SIDE_SESSIONS} side sessions running`)
    await expect(start(top.id, { prompt: 'one too many' })).rejects.toThrow(/the most Orbit runs at once/)
    setStatus(children[1]!.id, 'idle')
    expect(live(top)).toBe(MAX_LIVE_SIDE_SESSIONS - 1)
    await expect(start(top.id, { prompt: 'now there is room' })).resolves.toMatch(/^Started side session/)
  })

  it('calls made in parallel cannot pass it together: exactly the cap starts, the rest are refused', async () => {
    const top = await session()
    const results = await Promise.allSettled(Array.from({ length: MAX_LIVE_SIDE_SESSIONS + 4 }, (_, i) => start(top.id, { prompt: `parallel ${i}` })))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_LIVE_SIDE_SESSIONS)
    expect(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual(
      Array(4).fill(expect.stringMatching(/the most Orbit runs at once/)),
    )
    expect(live(top)).toBe(MAX_LIVE_SIDE_SESSIONS)
  })

  it('a side session whose turn ended but whose loop still runs counts as running', async () => {
    const top = await session()
    await start(top.id, { prompt: 'loop every minute' })
    const child = newestRun()
    setStatus(child.id, 'idle')
    expect(live(top)).toBe(0)
    const loop: BackgroundJob = { id: 'job-1', kind: 'loop', name: 'tick', startedAt: null, activity: null }
    setOwnRecord(db, child.id, { lastTurn: 'completed', recordActivityAt: Date.now(), jobsText: jobsText([loop]) })
    expect(live(top)).toBe(1)
    // And the list says it is still at work, not finished.
    expect(listSideSessions(db, top.id)).not.toMatch(/Finished its turn/)
  })

  it('a side session gone quiet (running, but last seen working long ago) is not held against the card', async () => {
    const top = await session()
    await start(top.id, { prompt: 'x' })
    const child = newestRun()
    expect(live(top)).toBe(1)
    db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(new Date(Date.now() - 24 * 3_600_000).toISOString(), child.id)
    expect(live(top)).toBe(0)
  })

  it('a start refused after the count (here, a full parent naming a missing folder) lets the card\'s next start through', async () => {
    const parent = await session({ permissionProfile: 'full' })
    await expect(start(parent.id, { prompt: 'x', folder: join(root, 'missing') })).rejects.toThrow()
    await expect(start(parent.id, { prompt: 'x' })).resolves.toMatch(/^Started side session/)
  })

  it('another card\'s side sessions do not count, and the top session itself is not a side session', async () => {
    const a = await session()
    const b = await session()
    for (let i = 0; i < 3; i++) await start(a.id, { prompt: `a ${i}` })
    expect(live(a)).toBe(3)
    expect(live(b)).toBe(0)
  })

  it('a card whose top is an outside session counts every run under it, through the outside session\'s own parent', async () => {
    // An outside Claude session started as a side session of another outside one (parent_ref holds a bare native ref).
    const topRef = '00000000-0000-4000-8000-0000000000a1'
    const midRef = '00000000-0000-4000-8000-0000000000a2'
    const { id: topId } = upsertExternalSession(db, { provider: 'claude', nativeRef: topRef, folder, title: 'Top', firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude' })
    const { id: midId } = upsertExternalSession(db, { provider: 'claude', nativeRef: midRef, folder, title: 'Mid', firstMessage: 'x', lastActivityAt: Date.now(), startedIn: 'claude', parentRef: topRef })
    const underTop = await session({ parent: { ref: { type: 'outside', id: topId }, fork: false } })
    const underMid = await session({ parent: { ref: { type: 'outside', id: midId }, fork: false } })
    expect(topOf(db, underMid)).toBe(`claude:${topRef}`)
    expect(live(underMid)).toBe(2)
    expect(topOf(db, underTop)).toBe(`claude:${topRef}`)
  })
})

describe('list_side_sessions', () => {
  it('says when there are none', async () => {
    const parent = await session()
    expect(listSideSessions(db, parent.id)).toBe('This session has no side sessions.')
  })

  it('refuses for a session still starting (no provider session yet), as start does', async () => {
    const parent = await session()
    db.prepare('UPDATE runs SET native_ref = NULL WHERE id = ?').run(parent.id)
    expect(() => listSideSessions(db, parent.id)).toThrow(PARENT_NOT_STARTED)
    await expect(start(parent.id, { prompt: 'x' })).rejects.toThrow(PARENT_NOT_STARTED)
  })

  it('lists only its own side sessions, oldest first, each with its standing, link and latest reply', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'First task' })
    const first = newestRun()
    await start(parent.id, { prompt: 'Second task', provider: 'codex' })
    const second = newestRun()
    await start(parent.id, { prompt: 'Third task' })
    const third = newestRun()
    await start(parent.id, { prompt: 'Fourth task' })
    await start(first.id, { prompt: 'A grandchild is not listed here' })
    setStatus(first.id, 'idle')
    appendEvent(db, first.id, { type: 'message', role: 'assistant', text: 'Fixed it in login.test.ts.', final: true })
    setStatus(second.id, 'failed')
    db.prepare('UPDATE runs SET error = ? WHERE id = ?').run('codex not found', second.id)
    openPending(db, third.id, { providerRequestId: 'p1', kind: 'approval', prompt: { tool: 'Bash' } })

    const out = listSideSessions(db, parent.id)
    const blocks = out.split('\n\n')
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toMatch(/^1\. .+ \(claude, claude-opus-5-5\): Finished its turn$/m)
    expect(blocks[0]).toContain(`Link: ${sessionLink('claude', first.nativeRef!)}`)
    expect(blocks[0]).toContain('   > Fixed it in login.test.ts.')
    expect(blocks[1]).toMatch(/^2\. .+ \(codex, .+\): Failed: codex not found$/m)
    expect(blocks[2]).toMatch(/^3\. .+: Waiting on the user to approve a tool call$/m)
    expect(blocks[3]).toMatch(/^4\. .+: Working$/m)
    expect(out).not.toContain('grandchild')
  })

  it('cuts a long reply and says where the rest is', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'x' })
    const child = newestRun()
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: 'y'.repeat(REPLY_CHARS + 50), final: true })
    const out = listSideSessions(db, parent.id)
    expect(out).toContain(`${'y'.repeat(REPLY_CHARS)}… (cut; open the link for the rest)`)
    expect(out).not.toContain('y'.repeat(REPLY_CHARS + 1))
  })

  it('cuts by characters, never through an emoji, and shows each side session\'s newest reply', async () => {
    const parent = await session()
    await start(parent.id, { prompt: 'x' })
    const child = newestRun()
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: 'An older reply', final: true })
    appendEvent(db, child.id, { type: 'message', role: 'assistant', text: '🚀'.repeat(REPLY_CHARS + 5), final: true })
    const out = listSideSessions(db, parent.id)
    expect(out).toContain(`${'🚀'.repeat(REPLY_CHARS)}… (cut;`)
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(out).not.toContain('An older reply')
  })
})
