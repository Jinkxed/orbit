// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ANSWER_CHANGED, QUESTION_CHANGED, REQUEST_REUSED, adopt, parseAdoptArgs, parseCompareRequest, previewOpinion, previewReview, startComparison } from '../../src/main/compare'
import type { CompareDeps } from '../../src/main/compare'
import { DECISION_CHANGED, FILE_CHANGED, FILE_GONE } from '../../src/main/context/packet'
import { HousekeeperJobs } from '../../src/main/housekeeper-jobs'
import type { Housekeeper, HousekeepingResult, HousekeepingTask } from '../../src/main/housekeeping'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { recordVersions } from '../../src/main/store/artifacts'
import { listComparisons } from '../../src/main/store/comparisons'
import { addCandidate, addOwn } from '../../src/main/store/decisions'
import { openDb, stmt } from '../../src/main/store/db'
import { createGoal } from '../../src/main/store/goals'
import { getRun, listEventsForRun, listForGoal, setGeneratedTitle, setRunEffort, setRunFast, setUpdateLine } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import { safeFileName } from '../../src/shared/compareText'
import { DEFAULT_MODEL, defaultCompareChoice, setDiscovered } from '../../src/shared/models'
import type { CompareRequest, CompareTarget, NormalizedEvent, OpinionPacket, ReviewPacket, Run } from '../../src/shared/types'
import { msg } from './helpers'

let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let sup: RunSupervisor
let deps: CompareDeps
let goalId: string
let home: string

function setup(hooks?: HousekeeperJobs) {
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {}, hooks)
  deps = { db, supervisor: sup, jobs: hooks ?? { artifactsSettled: async () => {} } }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-compare-')))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  const goal = createGoal(db, { title: 'Pricing model', icon: 'rocket', color: 'blue' })
  goalId = goal.id
  home = goal.homeFolder
  mkdirSync(home, { recursive: true })
  setup()
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** A claude run of the goal that answers `answer`, optionally writing (and recording) files first. */
async function answeredRun(instruction: string, answer: string, files: Record<string, string> = {}): Promise<Run> {
  const run = await sup.startRun(goalId, 'claude', msg(instruction))
  const paths = Object.entries(files).map(([name, body]) => {
    const path = join(home, name)
    writeFileSync(path, body)
    return path
  })
  if (paths.length) await recordVersions(db, goalId, run.id, paths, 'background')
  claude.emit(run.id, { type: 'message', role: 'assistant', text: answer, final: true })
  claude.emit(run.id, { type: 'turn.completed' })
  return getRun(db, run.id)!
}

function opinionRequest(p: OpinionPacket, over: Partial<CompareRequest> = {}): CompareRequest {
  return {
    requestId: randomUUID(),
    kind: 'second_opinion',
    target: { kind: 'answer', runId: p.answeredRunId },
    provider: 'codex',
    model: 'gpt-6.2-sol',
    effort: null,
    fast: false,
    note: '',
    removed: { decisionIds: [], versionIds: [] },
    shown: {
      decisions: p.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
      files: p.files.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince })),
      answerSha256: null,
      questionSha256: sha(p.question),
    },
    ...over,
  }
}

function reviewRequest(p: ReviewPacket, over: Partial<CompareRequest> = {}): CompareRequest {
  return {
    requestId: randomUUID(),
    kind: 'review',
    target: p.target,
    provider: 'codex',
    model: 'gpt-6.2-sol',
    effort: null,
    fast: false,
    note: '',
    removed: { decisionIds: [], versionIds: [] },
    shown: {
      decisions: p.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
      files: p.file ? [{ versionId: p.file.versionId, sha256: p.file.sha256, changedSince: false }] : [],
      answerSha256: p.answerText === null ? null : sha(p.answerText),
      questionSha256: null,
    },
    ...over,
  }
}

/** Every file under dir, as relative path -> contents. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out[join(e.parentPath, e.name).slice(dir.length + 1)] = readFileSync(join(e.parentPath, e.name), 'utf8')
  }
  return out
}

const firstUserMessage = (runId: string) =>
  (listEventsForRun(db, runId, { type: 'message' })[0] as Extract<NormalizedEvent, { type: 'message' }>).text

const parentStep = (stepId: string) =>
  (stmt(db, 'SELECT parent_step_id, action, instruction FROM steps WHERE id = ?').get(stepId) as {
    parent_step_id: string | null
    action: string | null
    instruction: string
  })

describe('second opinion', () => {
  it('second opinion starts in a fresh folder with source copies and no answer file', async () => {
    await answeredRun('Earlier research', 'earlier', { 'earlier.md': 'earlier notes' })
    const answered = await answeredRun('Draft the tiers', 'Three tiers', { 'tiers.md': 'the first answer file' })

    const packet = await previewOpinion(deps, goalId, answered.id)
    expect(packet.folder).toBe('fresh')
    const run = await startComparison(deps, goalId, opinionRequest(packet))

    expect(run.provider).toBe('codex')
    expect(run.folder).toBe(join(root, 'comparisons', run.id))
    expect(codex.callsOf('start')).toHaveLength(1)
    expect(codex.callsOf('start')[0]!.cfg.folder).toBe(run.folder)
    expect(tree(run.folder)).toEqual({ 'sources/earlier.md': 'earlier notes' })
    const message = codex.callsOf('start')[0]!.firstMessage
    expect(message).toContain('./sources/earlier.md')
    expect(message).not.toContain(home)
    expect(firstUserMessage(run.id)).toBe(message)

    const [c] = listComparisons(db, goalId)
    expect(c).toMatchObject({ kind: 'second_opinion', runId: run.id, sourceRunId: answered.id, answerText: 'Three tiers' })
    const step = parentStep(run.stepId)
    expect(step).toMatchObject({ parent_step_id: answered.stepId, action: 'second_opinion', instruction: `Second opinion on ${answered.title}` })
  })

  it('second opinion on a run that wrote no files runs in its folder', async () => {
    const answered = await answeredRun('Which database?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    expect(packet.folder).toBe('answered')
    const run = await startComparison(deps, goalId, opinionRequest(packet, { note: 'Be blunt' }))
    expect(run.folder).toBe(answered.folder)
    expect(existsSync(join(root, 'comparisons', run.id))).toBe(false)
    expect(parentStep(run.stepId).instruction).toBe('Be blunt')
    expect(codex.callsOf('start')[0]!.firstMessage.startsWith('Be blunt')).toBe(true)
  })

  it("a note's `/name` words go with the run; the answer's, in the packet, never do", async () => {
    const answered = await answeredRun('Which database, before /deploy now?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    await startComparison(deps, goalId, opinionRequest(packet, { note: 'use /simplify first' }))
    const sent = codex.callsOf('start')[0]!
    expect(sent.firstMessage).toContain('/deploy now')
    expect(sent.mentions).toEqual(['simplify'])
  })

  it('the opinion run\'s first message has no sentinel', async () => {
    addOwn(db, goalId, 'Prices in USD')
    const answered = await answeredRun('Draft the tiers', 'SENTINEL-ANSWER three tiers', { 'sentinel-file.md': 'SENTINEL-BODY' })
    addCandidate(db, { goalId, runId: answered.id, text: 'SENTINEL-DECISION annual discount', evidence: [] })
    setUpdateLine(db, answered.id, 'SENTINEL-LINE drafted tiers')
    setGeneratedTitle(db, answered.id, 'SENTINEL-TITLE tiers')

    const packet = await previewOpinion(deps, goalId, answered.id)
    const run = await startComparison(deps, goalId, opinionRequest(packet))
    const message = codex.callsOf('start')[0]!.firstMessage
    expect(message).toContain('Prices in USD')
    expect(message).not.toContain('SENTINEL')
    expect(firstUserMessage(run.id)).not.toContain('SENTINEL')
    expect(JSON.stringify(tree(run.folder))).not.toContain('SENTINEL')
  })

  it('rejects a kept decision edited after the preview, starting nothing', async () => {
    const own = addOwn(db, goalId, 'Prices in USD')
    const answered = await answeredRun('Draft the tiers', 'Three tiers')
    const packet = await previewOpinion(deps, goalId, answered.id)
    const req = opinionRequest(packet)
    req.shown.decisions = req.shown.decisions.map((d) => (d.id === own.id ? { ...d, text: 'Prices in EUR' } : d))
    await expect(startComparison(deps, goalId, req)).rejects.toThrow(DECISION_CHANGED)
    expect(codex.callsOf('start')).toHaveLength(0)
    expect(listComparisons(db, goalId)).toHaveLength(0)
  })

  it('rejects a source file edited after the preview and leaves no folder', async () => {
    await answeredRun('Earlier research', 'earlier', { 'earlier.md': 'earlier notes' })
    const answered = await answeredRun('Draft the tiers', 'Three tiers', { 'tiers.md': 'x' })
    const packet = await previewOpinion(deps, goalId, answered.id)
    writeFileSync(join(home, 'earlier.md'), 'edited')
    const before = listForGoal(db, goalId).length
    await expect(startComparison(deps, goalId, opinionRequest(packet))).rejects.toThrow(FILE_CHANGED)
    expect(listForGoal(db, goalId)).toHaveLength(before)
    expect(existsSync(join(root, 'comparisons')) ? readdirSync(join(root, 'comparisons')) : []).toEqual([])
  })
})

describe('second opinion, question', () => {
  it('rejects when the question changed since the preview, starting nothing', async () => {
    const answered = await answeredRun('Which database?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    claude.emit(answered.id, { type: 'message', role: 'user', text: 'Which cache?', final: true })
    claude.emit(answered.id, { type: 'message', role: 'assistant', text: 'Redis', final: true })
    await expect(startComparison(deps, goalId, opinionRequest(packet))).rejects.toThrow(QUESTION_CHANGED)
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('rejects a question hash that is not the shown question', async () => {
    const answered = await answeredRun('Which database?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    const req = opinionRequest(packet)
    await expect(startComparison(deps, goalId, { ...req, shown: { ...req.shown, questionSha256: sha('Something else') } })).rejects.toThrow(QUESTION_CHANGED)
  })

  it('rejects an opinion request that carries no question hash', async () => {
    const answered = await answeredRun('Which database?', 'Postgres')
    const req = opinionRequest(await previewOpinion(deps, goalId, answered.id))
    await expect(startComparison(deps, goalId, { ...req, shown: { ...req.shown, questionSha256: null } })).rejects.toThrow('Invalid comparison')
    expect(codex.callsOf('start')).toHaveLength(0)
  })
})

describe('second opinion, changed files', () => {
  it('parses changedSince on each shown file', async () => {
    const answered = await answeredRun('Draft', 'Three tiers')
    const req = opinionRequest(await previewOpinion(deps, goalId, answered.id))
    req.shown.files = [{ versionId: 'v1', sha256: 's1', changedSince: true }, { versionId: 'v2', sha256: 's2', changedSince: false }]
    expect(parseCompareRequest(JSON.parse(JSON.stringify(req))).shown.files).toEqual(req.shown.files)
  })

  it('in the answered folder, rejects a kept file edited after the preview, starting nothing', async () => {
    await answeredRun('Earlier research', 'earlier', { 'earlier.md': 'earlier notes' })
    const answered = await answeredRun('Which database?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    expect(packet.folder).toBe('answered')
    writeFileSync(join(home, 'earlier.md'), 'edited')
    await expect(startComparison(deps, goalId, opinionRequest(packet))).rejects.toThrow(FILE_CHANGED)
    expect(codex.callsOf('start')).toHaveLength(0)
    expect(listComparisons(db, goalId)).toHaveLength(0)
  })

  it('in the answered folder, starts when the edited file was removed from the preview', async () => {
    await answeredRun('Earlier research', 'earlier', { 'earlier.md': 'earlier notes' })
    const answered = await answeredRun('Which database?', 'Postgres')
    const packet = await previewOpinion(deps, goalId, answered.id)
    writeFileSync(join(home, 'earlier.md'), 'edited')
    const versionId = packet.files[0]!.versionId
    const run = await startComparison(deps, goalId, opinionRequest(packet, { removed: { decisionIds: [], versionIds: [versionId] } }))
    expect(run.folder).toBe(answered.folder)
  })

  it('in a fresh folder, rejects a kept file shown clean that is changed now', async () => {
    await answeredRun('Earlier research', 'earlier', { 'earlier.md': 'earlier notes' })
    const answered = await answeredRun('Draft the tiers', 'Three tiers', { 'tiers.md': 'x' })
    const packet = await previewOpinion(deps, goalId, answered.id)
    writeFileSync(join(home, 'earlier.md'), 'edited')
    await expect(startComparison(deps, goalId, opinionRequest(packet))).rejects.toThrow(FILE_CHANGED)
    expect(codex.callsOf('start')).toHaveLength(0)
  })
})

describe('review', () => {
  it('review of a file starts with the snapshot in reviewed/', async () => {
    const name = 'price  list<v1>.md'
    const writer = await answeredRun('Write the price list', 'done', { [name]: 'Basic 10, Pro 20' })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const target: CompareTarget = { kind: 'file', versionId: version!.id }
    const packet = await previewReview(deps, goalId, target)
    const run = await startComparison(deps, goalId, reviewRequest(packet))

    expect(run.folder).toBe(join(root, 'comparisons', run.id))
    const onDisk = safeFileName(join(home, name))
    expect(onDisk).not.toBe(name)
    expect(tree(run.folder)).toEqual({ [`reviewed/${onDisk}`]: 'Basic 10, Pro 20' })
    expect(codex.callsOf('start')[0]!.firstMessage).toContain(`./reviewed/${onDisk} `)

    const [c] = listComparisons(db, goalId)
    expect(c).toMatchObject({ kind: 'review', sourceRunId: writer.id, targetSha256: sha('Basic 10, Pro 20'), answerText: null })
    expect(c!.snapshotPath).toBe(join(root, 'snapshots', sha('Basic 10, Pro 20'), name))
    expect(parentStep(run.stepId)).toMatchObject({ parent_step_id: writer.stepId, action: 'review', instruction: `Review of ${name}` })
  })

  it('review rejects a file edited after preview', async () => {
    await answeredRun('Write the price list', 'done', { 'prices.md': 'Basic 10' })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const packet = await previewReview(deps, goalId, { kind: 'file', versionId: version!.id })
    writeFileSync(join(home, 'prices.md'), 'Basic 12')
    const before = listForGoal(db, goalId).length
    await expect(startComparison(deps, goalId, reviewRequest(packet))).rejects.toThrow(FILE_CHANGED)
    expect(listForGoal(db, goalId)).toHaveLength(before)
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('review rejects an answer that changed after preview', async () => {
    const answered = await answeredRun('Draft the tiers', 'Three tiers')
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    claude.emit(answered.id, { type: 'message', role: 'assistant', text: 'Four tiers', final: true })
    await expect(startComparison(deps, goalId, reviewRequest(packet))).rejects.toThrow(ANSWER_CHANGED)
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('review of an answer runs in a fresh empty folder with the exact answer', async () => {
    const answered = await answeredRun('Draft the tiers', 'Three  tiers <b>')
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    const run = await startComparison(deps, goalId, reviewRequest(packet))
    expect(run.folder).toBe(join(root, 'comparisons', run.id))
    expect(tree(run.folder)).toEqual({})
    expect(codex.callsOf('start')[0]!.firstMessage).toContain('Three  tiers <b>')
    expect(listComparisons(db, goalId)[0]).toMatchObject({ answerText: 'Three  tiers <b>', sourceRunId: answered.id })
    expect(parentStep(run.stepId).instruction).toBe(`Review of ${answered.title}`)
  })

  it('same requestId twice starts one adapter run', async () => {
    const answered = await answeredRun('Draft the tiers', 'Three tiers')
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    const req = reviewRequest(packet)
    const [a, b] = await Promise.all([startComparison(deps, goalId, req), startComparison(deps, goalId, req)])
    const c = await startComparison(deps, goalId, req)
    expect(codex.callsOf('start')).toHaveLength(1)
    expect(new Set([a.id, b.id, c.id]).size).toBe(1)
    expect(listComparisons(db, goalId)).toHaveLength(1)
  })
})

describe('adopt', () => {
  async function reviewed() {
    const source = await answeredRun('Draft the tiers', 'Three tiers')
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: source.id })
    const review = await startComparison(deps, goalId, reviewRequest(packet))
    codex.emit(review.id, { type: 'message', role: 'assistant', text: 'Findings\n1. Fix A\n2. Fix B\n3. Fix C', final: true })
    codex.emit(review.id, { type: 'turn.completed' })
    return { source, review }
  }

  it('adopt starts one step on the source provider with only the selected findings', async () => {
    const { source, review } = await reviewed()
    const requestId = randomUUID()
    const run = await adopt(deps, review.id, ['f1', 'f3'], requestId)
    await adopt(deps, review.id, ['f1', 'f3'], requestId)

    expect(claude.callsOf('start')).toHaveLength(2) // the source run, then one adopt
    const start = claude.callsOf('start')[1]!
    expect(start.cfg).toMatchObject({ runId: run.id, folder: source.folder, model: source.model })
    expect(start.firstMessage).toContain('Fix A')
    expect(start.firstMessage).toContain('Fix C')
    expect(start.firstMessage).not.toContain('Fix B')
    expect(start.firstMessage).toContain(source.title)
    expect(run.provider).toBe('claude')
    expect(parentStep(run.stepId)).toMatchObject({ action: 'adopt', parent_step_id: review.stepId })
    const adopted = listComparisons(db, goalId).filter((c) => c.kind === 'adopt')
    expect(adopted).toHaveLength(1)
    expect(adopted[0]).toMatchObject({ runId: run.id, sourceRunId: review.id, target: { kind: 'answer', runId: source.id } })
  })

  it("adopt fits the reviewed run's effort and speed to its model as the catalog has it now", async () => {
    const { source, review } = await reviewed()
    setRunEffort(db, source.id, 'max')
    setRunFast(db, source.id, true)
    // Discovered since the reviewed run started: Opus 5.5 with fewer levels and no fast mode.
    setDiscovered({ claude: [{ id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], current: true }] })
    const run = await adopt(deps, review.id, ['f1'], randomUUID())
    expect(run).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', fast: false })
    expect(claude.callsOf('start')[1]!.cfg).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', fast: false })
  })

  it("adopt of a run on a model its CLI no longer lists starts on the provider's available default instead", async () => {
    const { review } = await reviewed()
    // Discovered since the reviewed run started: Claude lists Opus 6 alone, so Opus 5.5 (the run's, and the provider's
    // default) is retired.
    setDiscovered({ claude: [{ id: 'claude-opus-6', provider: 'claude', label: 'Opus 6', fast: true, current: true }] })
    const run = await adopt(deps, review.id, ['f1'], randomUUID())
    expect(run).toMatchObject({ provider: 'claude', model: 'claude-opus-6', effort: 'high' })
    expect(claude.callsOf('start')[1]!.cfg).toMatchObject({ model: 'claude-opus-6', effort: 'high' })
  })

  it('adopt of a file review names the version and its snapshot', async () => {
    const writer = await answeredRun('Write the price list', 'done', { 'prices.md': 'Basic 10' })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const packet = await previewReview(deps, goalId, { kind: 'file', versionId: version!.id })
    const review = await startComparison(deps, goalId, reviewRequest(packet))
    codex.emit(review.id, { type: 'message', role: 'assistant', text: 'No numbered list here', final: true })
    const run = await adopt(deps, review.id, ['f1'], randomUUID())
    const message = claude.callsOf('start')[1]!.firstMessage
    expect(message).toContain(join(home, 'prices.md'))
    expect(message).toContain(sha('Basic 10'))
    expect(message).toContain(join(root, 'snapshots', sha('Basic 10'), 'prices.md'))
    expect(message).toContain('No numbered list here')
    expect(run.folder).toBe(writer.folder)
    expect(listComparisons(db, goalId).find((c) => c.kind === 'adopt')!.snapshotPath).toBe(join(root, 'snapshots', sha('Basic 10'), 'prices.md'))
  })

  it('adopt rejects an unknown finding id', async () => {
    const { review } = await reviewed()
    await expect(adopt(deps, review.id, ['f1', 'f9'], randomUUID())).rejects.toThrow(/finding/i)
    await expect(adopt(deps, review.id, [], randomUUID())).rejects.toThrow(/finding/i)
    expect(claude.callsOf('start')).toHaveLength(1)
  })

  it('adopt rejects a run that is not a review', async () => {
    const source = await answeredRun('Draft the tiers', 'Findings\n1. x')
    await expect(adopt(deps, source.id, ['f1'], randomUUID())).rejects.toThrow(/review/i)
  })
})

class FakeHousekeeper implements Housekeeper {
  readonly tasks: HousekeepingTask[] = []
  run<T>(task: HousekeepingTask): Promise<HousekeepingResult<T>> {
    this.tasks.push(task)
    const value = {
      title: { title: 'T' }, update: { line: 'Did it' }, decision: { status: 'none', text: null }, waiting: { waiting: false },
    }[task as 'title']
    return Promise.resolve({ value: value as T, model: 'fake', backend: 'claude', ms: 1 })
  }
}

describe('housekeeping', () => {
  it('comparison runs get no decision job and no waiting check: Chad never replies to one', async () => {
    const hk = new FakeHousekeeper()
    const jobs = new HousekeeperJobs(db, () => hk, () => {}, { log: () => {} })
    setup(jobs)
    const answered = await answeredRun('Draft', 'Three tiers')
    await jobs.idle()
    expect(hk.tasks).toEqual(['waiting', 'update', 'decision'])
    hk.tasks.length = 0

    const packet = await previewOpinion(deps, goalId, answered.id)
    const opinion = await startComparison(deps, goalId, opinionRequest(packet))
    codex.emit(opinion.id, { type: 'message', role: 'assistant', text: 'Two tiers', final: true })
    codex.emit(opinion.id, { type: 'turn.completed' })
    const review = await startComparison(deps, goalId, reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })))
    codex.emit(review.id, { type: 'message', role: 'assistant', text: 'Findings\n1. x', final: true })
    codex.emit(review.id, { type: 'turn.completed' })
    await jobs.idle()
    expect(hk.tasks).toEqual(['update', 'update'])
  })
})

describe('defaults and parsing', () => {
  it('default provider is the other provider', () => {
    expect(defaultCompareChoice('claude')).toEqual({ provider: 'codex', model: DEFAULT_MODEL.codex.model, effort: null, fast: false })
    expect(defaultCompareChoice('codex')).toEqual({ provider: 'claude', model: DEFAULT_MODEL.claude.model, effort: 'high', fast: false })
    expect(defaultCompareChoice('gemini')).toEqual({ provider: 'claude', model: DEFAULT_MODEL.claude.model, effort: 'high', fast: false })
  })

  it('parses a request field by field and rejects anything malformed', async () => {
    const answered = await answeredRun('Draft the tiers', 'Three tiers')
    const req = reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: answered.id }))
    expect(parseCompareRequest(JSON.parse(JSON.stringify({ ...req, extra: 1 })))).toEqual(req)
    // Any provider with one of its own catalog models: Gemini included.
    const gemini = { ...req, provider: 'gemini' as const, model: 'gemini-4-hydrogen', effort: 'high' }
    expect(parseCompareRequest(JSON.parse(JSON.stringify(gemini)))).toEqual(gemini)
    const { fast: _fast, ...noFast } = req
    expect(() => parseCompareRequest(noFast)).toThrow()
    expect(() => parseCompareRequest({ ...req, fast: 'yes' })).toThrow()
    expect(parseCompareRequest({ ...req, fast: true }).fast).toBe(true)
    expect(() => parseCompareRequest({ ...req, effort: 'turbo' })).toThrow(`Unknown effort turbo for ${req.model}`)
    for (const bad of [
      null,
      { ...req, requestId: '' },
      { ...req, kind: 'adopt' },
      { ...req, target: { kind: 'file' } },
      { ...req, provider: 'gemma' },
      { ...req, provider: 'gemini' },
      { ...req, provider: 'gemini', model: 'gpt-6.2-sol' },
      { ...req, model: 'claude-opus-5-5' },
      { ...req, effort: 3 },
      { ...req, note: null },
      { ...req, removed: { decisionIds: [1], versionIds: [] } },
      { ...req, shown: { ...req.shown, decisions: [{ id: 'x', text: 'y', madeBy: 'bot' }] } },
      { ...req, shown: { ...req.shown, answerSha256: 5 } },
      { ...req, shown: { ...req.shown, questionSha256: 5 } },
      { ...req, shown: { ...req.shown, files: [{ versionId: 'v', sha256: 's', changedSince: false }, { versionId: 'v', sha256: 't', changedSince: false }] } },
      { ...req, shown: { ...req.shown, decisions: [{ id: 'd', text: 'a', madeBy: 'chad' }, { id: 'd', text: 'b', madeBy: 'chad' }] } },
      { ...req, shown: { ...req.shown, files: [{ versionId: 'v', sha256: 's' }] } },
      { ...req, shown: { ...req.shown, files: [{ versionId: 'v', sha256: 's', changedSince: 'no' }] } },
    ]) {
      expect(() => parseCompareRequest(bad)).toThrow('Invalid comparison')
    }
  })
})

describe('fix round', () => {
  it('editing the live file after a review starts leaves reviewed/ and the stored snapshot unchanged', async () => {
    await answeredRun('Write the price list', 'done', { 'prices.md': 'Basic 10' })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const run = await startComparison(deps, goalId, reviewRequest(await previewReview(deps, goalId, { kind: 'file', versionId: version!.id })))
    writeFileSync(join(home, 'prices.md'), 'Basic 99')
    const [c] = listComparisons(db, goalId)
    expect(readFileSync(join(run.folder, 'reviewed', 'prices.md'), 'utf8')).toBe('Basic 10')
    expect(readFileSync(c!.snapshotPath!, 'utf8')).toBe('Basic 10')
    expect(c!.targetSha256).toBe(sha('Basic 10'))
  })

  it('a reused requestId for another target, kind or goal rejects instead of returning that run', async () => {
    const a = await answeredRun('Draft the tiers', 'Three tiers')
    const b = await answeredRun('Draft the bands', 'Two bands')
    const req = reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: a.id }))
    const first = startComparison(deps, goalId, req)
    const other = reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: b.id }), { requestId: req.requestId })
    // In flight, then committed.
    await expect(startComparison(deps, goalId, other)).rejects.toThrow(REQUEST_REUSED)
    const run = await first
    await expect(startComparison(deps, goalId, other)).rejects.toThrow(REQUEST_REUSED)
    await expect(startComparison(deps, goalId, { ...req, kind: 'second_opinion' })).rejects.toThrow(REQUEST_REUSED)
    const goal2 = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' }).id
    await expect(startComparison(deps, goal2, req)).rejects.toThrow(REQUEST_REUSED)
    await expect(adopt(deps, run.id, ['f1'], req.requestId)).rejects.toThrow(REQUEST_REUSED)
    expect((await startComparison(deps, goalId, req)).id).toBe(run.id)
    expect(codex.callsOf('start')).toHaveLength(1)
  })

  it('adopt args parse rejects bad findingIds and ids', () => {
    expect(parseAdoptArgs('r', ['f1', 'f1', 'f2'], 'q')).toEqual(['r', ['f1', 'f2'], 'q'])
    for (const [r, f, q] of [
      ['r', [], 'q'], ['r', 'f1', 'q'], ['r', [1], 'q'], ['r', [''], 'q'], ['r', null, 'q'], ['', ['f1'], 'q'], ['r', ['f1'], 7],
    ] as [unknown, unknown, unknown][]) {
      expect(() => parseAdoptArgs(r, f, q)).toThrow('Invalid adopt')
    }
  })

  it('adopt rejects when the reviewed version row is gone', async () => {
    await answeredRun('Write the price list', 'done', { 'prices.md': 'Basic 10' })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const review = await startComparison(deps, goalId, reviewRequest(await previewReview(deps, goalId, { kind: 'file', versionId: version!.id })))
    codex.emit(review.id, { type: 'message', role: 'assistant', text: 'Findings\n1. Fix', final: true })
    db.exec('PRAGMA foreign_keys = OFF')
    stmt(db, 'DELETE FROM artifact_versions WHERE id = ?').run(version!.id)
    await expect(adopt(deps, review.id, ['f1'], randomUUID())).rejects.toThrow(FILE_GONE)
    expect(claude.callsOf('start')).toHaveLength(1)
  })

  it('source copies with colliding names all get distinct names, including a literal 2- name', async () => {
    mkdirSync(join(home, 'sub'), { recursive: true })
    await answeredRun('Earlier', 'earlier', { 'a.md': 'top', 'sub/a.md': 'nested', '2-a.md': 'literal' })
    const answered = await answeredRun('Draft', 'Three tiers', { 'tiers.md': 'x' })
    const run = await startComparison(deps, goalId, opinionRequest(await previewOpinion(deps, goalId, answered.id)))
    const files = tree(run.folder)
    expect(Object.keys(files)).toHaveLength(3)
    expect(Object.values(files).sort()).toEqual(['literal', 'nested', 'top'])
    const message = codex.callsOf('start')[0]!.firstMessage
    for (const name of Object.keys(files)) expect(message).toContain(`./${name} `)
  })

  it('a run whose adapter fails to start keeps its folder', async () => {
    const answered = await answeredRun('Draft', 'Three tiers')
    codex.startError = new Error('spawn failed')
    const run = await startComparison(deps, goalId, reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })))
    expect(run.status).toBe('failed')
    expect(existsSync(run.folder)).toBe(true)
  })

  it('runs carry their step action', async () => {
    const answered = await answeredRun('Draft', 'Three tiers')
    const run = await startComparison(deps, goalId, opinionRequest(await previewOpinion(deps, goalId, answered.id)))
    expect(answered.stepAction).toBeNull()
    expect(getRun(db, run.id)!.stepAction).toBe('second_opinion')
    expect(listForGoal(db, goalId).map((r) => r.stepAction)).toEqual([null, 'second_opinion'])
  })
})

describe('acceptance fixes', () => {
  async function fileReview(body: string) {
    const writer = await answeredRun('Write the price list', 'done', { 'prices.md': body })
    const [version] = stmt(db, 'SELECT id FROM artifact_versions').all() as { id: string }[]
    const packet = await previewReview(deps, goalId, { kind: 'file', versionId: version!.id })
    const review = await startComparison(deps, goalId, reviewRequest(packet))
    codex.emit(review.id, { type: 'message', role: 'assistant', text: 'Findings\n1. Raise Pro', final: true })
    return { writer, review }
  }

  it('adopt applies findings to the current file, keeps later edits, and names the snapshot only as the reference', async () => {
    const { review } = await fileReview('Basic 10')
    writeFileSync(join(home, 'prices.md'), 'Basic 10\nTeam 30')
    await adopt(deps, review.id, ['f1'], randomUUID())
    const lines = claude.callsOf('start')[1]!.firstMessage.split('\n')
    const path = join(home, 'prices.md')
    const snapshot = join(root, 'snapshots', sha('Basic 10'), 'prices.md')
    expect(lines.slice(0, 5)).toEqual([
      `Apply these review findings to the current file at ${path}.`,
      'Edit the file as it is now: keep every change made to it since the review, and never restore or copy the reviewed version over it.',
      `The review looked at the version with SHA-256 ${sha('Basic 10')}. A read-only copy of that version is at ${snapshot}. Use it only as the reference for what was reviewed, never as content to write.`,
      `The current file has SHA-256 ${sha('Basic 10\nTeam 30')}, which differs from the reviewed version: it changed since the review, so apply each finding to the current text where it still applies.`,
      '',
    ])
    expect(lines.slice(5)).toEqual(['Findings', '1. Raise Pro'])
    expect(lines.join('\n')).not.toContain('may have changed')
  })

  it('adopt says when the current file still matches the reviewed version', async () => {
    const { review } = await fileReview('Basic 10')
    await adopt(deps, review.id, ['f1'], randomUUID())
    const message = claude.callsOf('start')[1]!.firstMessage
    expect(message).toContain(`The current file has SHA-256 ${sha('Basic 10')}, the same as the reviewed version.`)
    expect(message).toContain('keep every change made to it since the review')
  })

  it('an answer review copies the files the answered run wrote into files/ and lists them with their hashes', async () => {
    mkdirSync(join(home, 'sub'), { recursive: true })
    await answeredRun('Earlier', 'earlier', { 'other.md': 'not this run' })
    const answered = await answeredRun('Write it', 'I created answer.md', { 'answer.md': 'A', 'sub/answer.md': 'B', 'notes.md': 'N' })
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    const run = await startComparison(deps, goalId, reviewRequest(packet))

    expect(tree(run.folder)).toEqual({ 'files/answer.md': 'A', 'files/notes.md': 'N', 'files/2-answer.md': 'B' })
    const message = codex.callsOf('start')[0]!.firstMessage
    expect(message).toContain('Files the answer wrote')
    expect(message).toContain(`- ./files/answer.md (SHA-256 ${sha('A')})`)
    expect(message).toContain(`- ./files/notes.md (SHA-256 ${sha('N')})`)
    expect(message).toContain(`- ./files/2-answer.md (SHA-256 ${sha('B')})`)
    expect(message).not.toContain('other.md')
    // The files come before the fenced answer, inside the Orbit context.
    expect(message.indexOf('Files the answer wrote')).toBeLessThan(message.indexOf('<reviewed_answer>'))
    expect(message.indexOf('Files the answer wrote')).toBeGreaterThan(message.indexOf('<orbit_context>'))
  })

  it('an answer review lists a file whose bytes changed since it was recorded as changed and does not copy it', async () => {
    const answered = await answeredRun('Write it', 'I created both', { 'answer.md': 'A', 'notes.md': 'N' })
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    writeFileSync(join(home, 'notes.md'), 'N edited')
    const run = await startComparison(deps, goalId, reviewRequest(packet))

    expect(tree(run.folder)).toEqual({ 'files/answer.md': 'A' })
    const message = codex.callsOf('start')[0]!.firstMessage
    expect(message).toContain(`- ./files/answer.md (SHA-256 ${sha('A')})`)
    expect(message).toContain(`- notes.md (SHA-256 ${sha('N')}): changed since the answer recorded it, not copied`)
    expect(message).not.toContain('./files/notes.md')
  })

  it('an answer review lists a file a later run edited as changed since, not copied', async () => {
    const answered = await answeredRun('Write it', 'I created both', { 'answer.md': 'A', 'notes.md': 'N' })
    await answeredRun('Edit notes', 'edited', { 'notes.md': 'N by a later run' })
    const packet = await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })
    const run = await startComparison(deps, goalId, reviewRequest(packet))

    expect(tree(run.folder)).toEqual({ 'files/answer.md': 'A' })
    const message = codex.callsOf('start')[0]!.firstMessage
    expect(message).toContain(`- ./files/answer.md (SHA-256 ${sha('A')})`)
    expect(message).toContain(`- notes.md (SHA-256 ${sha('N')}): changed since the answer recorded it, not copied`)
    expect(message).not.toContain(sha('N by a later run'))
  })

  it('an answer review of a run that wrote no files has no files/ folder and no files list', async () => {
    const answered = await answeredRun('Draft', 'Three tiers')
    const run = await startComparison(deps, goalId, reviewRequest(await previewReview(deps, goalId, { kind: 'answer', runId: answered.id })))
    expect(tree(run.folder)).toEqual({})
    expect(codex.callsOf('start')[0]!.firstMessage).not.toContain('Files the answer wrote')
  })
})
