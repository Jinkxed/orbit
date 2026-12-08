// @vitest-environment node
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPacket } from '../../src/main/context/packet'
import { renderContext } from '../../src/shared/handoffText'
import { dbPath } from '../../src/main/paths'
import { FakeAdapter } from '../../src/main/providers/fake'
import { recordVersions } from '../../src/main/store/artifacts'
import { addCandidate, addOwn, confirm, dismiss } from '../../src/main/store/decisions'
import { openDb } from '../../src/main/store/db'
import { createGoal } from '../../src/main/store/goals'
import { answerPending, getRun, listEventsForGoal, listForGoal, openPending } from '../../src/main/store/runs'
import { RunSupervisor } from '../../src/main/supervisor'
import type { HandoffPacket, HandoffRequest, Run } from '../../src/shared/types'
import { msg } from './helpers'


/** A file's SHA-256, read directly. */
const hashFile = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
let root: string
let db: DatabaseSync
let claude: FakeAdapter
let codex: FakeAdapter
let sup: RunSupervisor
let goalId: string
let file: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-handoff-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {})
  goalId = createGoal(db, { title: 'Pricing model', icon: 'rocket', color: 'blue' }).id
  file = join(root, 'tiers.md')
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

/** A finished Claude run that wrote one file, plus one decision of Chad's and one generated candidate. */
async function sourceRun(): Promise<Run> {
  const run = await sup.startRun(goalId, 'claude', msg('Draft the pricing tiers'), { folder: root })
  writeFileSync(file, 'tiers v1')
  await recordVersions(db, goalId, run.id, [file], 'background')
  addOwn(db, goalId, 'Three tiers, not four')
  addCandidate(db, { goalId, runId: run.id, text: 'Annual discount is 15%', evidence: [] })
  claude.emit(run.id, { type: 'turn.completed' })
  return getRun(db, run.id)!
}

/** What the renderer sends back after showing the preview. */
const request = (packet: HandoffPacket, removed: HandoffRequest['removed'] = { decisionIds: [], versionIds: [] }): HandoffRequest => ({
  fromRunId: packet.fromRunId!,
  removed,
  decisions: packet.decisions.map((d) => ({ id: d.id, text: d.text, madeBy: d.madeBy })),
  questionIds: packet.openQuestions.map((q) => q.id),
  files: packet.files.map((f) => ({ versionId: f.versionId, sha256: f.sha256, changedSince: f.changedSince })),
})

const sentText = () => codex.callsOf('start')[0]!.firstMessage

describe('handoff', () => {
  it('startRun with handoff sends the rendered packet as the first message and records the handoff and parent step', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    const run = await sup.startRun(goalId, 'codex', msg('Finish the tier table'), { handoff: request(preview) })

    const expected = `Finish the tier table\n\n${renderContext(preview, { decisionIds: [], versionIds: [] })}`
    const sent = codex.callsOf('start')[0]!.firstMessage
    expect(sent).toBe(expected)
    expect(sent.startsWith('Finish the tier table\n')).toBe(true)
    expect(sent).toContain('Three tiers, not four')
    expect(sent).toContain('Annual discount is 15% (proposed, not confirmed)')
    expect(sent).toContain(hashFile(file).slice(0, 12))

    // The stored first user message is the packet text; the step keeps Chad's plain instruction as its title.
    const first = listEventsForGoal(db, goalId, 0).find((e) => e.runId === run.id && e.event.type === 'message')
    // Stored with the instruction and the context apart, so the log never splits the text.
    const context = expected.slice('Finish the tier table\n\n'.length)
    expect(context.startsWith('<orbit_context>')).toBe(true)
    expect(first?.event).toEqual({
      type: 'message',
      role: 'user',
      text: expected,
      final: true,
      handoff: { instruction: 'Finish the tier table', context, items: 3 },
    })
    expect(run.title).toBe('Finish the tier table')

    const handoff = db.prepare('SELECT step_id, from_run_id, packet, removed FROM handoffs').all() as {
      step_id: string; from_run_id: string; packet: string; removed: string
    }[]
    expect(handoff).toHaveLength(1)
    expect(handoff[0]).toMatchObject({ step_id: run.stepId, from_run_id: source.id })
    // The packet is what Orbit added; the instruction is the step's own.
    const stored = JSON.parse(handoff[0]!.packet) as Record<string, unknown>
    expect(stored).toMatchObject({ goalId, fromRunId: source.id })
    expect(stored).not.toHaveProperty('instruction')
    const step = db.prepare('SELECT parent_step_id FROM steps WHERE id = ?').get(run.stepId) as { parent_step_id: string }
    expect(step.parent_step_id).toBe(source.stepId)
    expect(getRun(db, run.id)?.handedOffFrom).toBe(source.id)
    expect(listForGoal(db, goalId).map((r) => r.handedOffFrom)).toEqual([null, source.id])
  })

  it('removed decisions and files are left out of the packet sent', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    const removed = { decisionIds: [preview.decisions[0]!.id], versionIds: [preview.files[0]!.versionId] }
    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview, removed) })
    const sent = codex.callsOf('start')[0]!.firstMessage
    expect(sent).not.toContain('Three tiers, not four')
    expect(sent).toContain('Annual discount is 15%')
    expect(sent).not.toContain('tiers.md')
  })

  it('a file shown as changed sends the hash shown, even after a newer version is recorded', async () => {
    const source = await sourceRun()
    const shown = hashFile(file)
    writeFileSync(file, 'tiers v2')
    const preview = await buildPacket(db, goalId, source.id)
    expect(preview.files[0]).toMatchObject({ sha256: shown, changedSince: true })
    // Recorded as a newer version before Chad presses Send.
    await recordVersions(db, goalId, source.id, [file], 'background')

    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview) })
    const sent = sentText()
    expect(sent).toContain(`(${shown.slice(0, 12)}) (changed since recorded)`)
    expect(sent).not.toContain(hashFile(file).slice(0, 12))
    const stored = JSON.parse((db.prepare('SELECT packet FROM handoffs').get() as { packet: string }).packet) as HandoffPacket
    expect(stored.files).toEqual([expect.objectContaining({ versionId: preview.files[0]!.versionId, sha256: shown, changedSince: true })])
  })

  it('a file shown clean that changed on disk since the preview rejects the send', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    expect(preview.files[0]!.changedSince).toBe(false)
    writeFileSync(file, 'edited after the preview')
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview) })).rejects.toThrow(
      'A file changed since the preview. Review again.',
    )
    expect(codex.callsOf('start')).toHaveLength(0)
    // Removed from the handoff, the same change does not block it.
    const removed = { decisionIds: [], versionIds: [preview.files[0]!.versionId] }
    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview, removed) })
    expect(sentText()).not.toContain('tiers.md')
  })

  it('a decision or question that appears after the preview is not sent', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    addOwn(db, goalId, 'Late decision nobody previewed')
    openPending(db, source.id, { providerRequestId: 'late', kind: 'question', prompt: { input: { questions: [{ question: 'Late question?' }] } } })
    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview) })
    const sent = sentText()
    expect(sent).toContain('Three tiers, not four')
    expect(sent).not.toContain('Late decision nobody previewed')
    expect(sent).not.toContain('Late question?')
  })

  it('a shown question answered since the preview is dropped', async () => {
    const source = await sourceRun()
    const q = openPending(db, source.id, { providerRequestId: 'q', kind: 'question', prompt: { input: { questions: [{ question: 'Free tier?' }] } } })
    const preview = await buildPacket(db, goalId, source.id)
    expect(preview.openQuestions.map((x) => x.text)).toEqual(['Free tier?'])
    answerPending(db, q.id)
    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview) })
    expect(sentText()).not.toContain('Free tier?')
  })

  it('a shown decision edited, confirmed or dismissed since the preview rejects the send', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    const [own, candidate] = preview.decisions
    const stale = 'A decision changed since the preview. Review again.'

    confirm(db, candidate!.id) // same text, but now Chad's: the label sent would differ from the one shown
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(preview) })).rejects.toThrow(stale)

    const fresh = await buildPacket(db, goalId, source.id)
    confirm(db, own!.id, 'Three tiers, maybe four')
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(fresh) })).rejects.toThrow(stale)

    const again = await buildPacket(db, goalId, source.id)
    dismiss(db, again.decisions[0]!.id)
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(again) })).rejects.toThrow(stale)
    expect(codex.callsOf('start')).toHaveLength(0)

    // A decision Chad removed in the preview may change freely.
    const last = await buildPacket(db, goalId, source.id)
    dismiss(db, last.decisions[0]!.id)
    await sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: request(last, { decisionIds: [last.decisions[0]!.id], versionIds: [] }) })
    expect(codex.callsOf('start')).toHaveLength(1)
  })

  it("another goal's real file version is rejected", async () => {
    const source = await sourceRun()
    const other = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' }).id
    const foreignRun = await sup.startRun(other, 'claude', msg('Elsewhere'), { folder: root })
    const foreignFile = join(root, 'other.md')
    writeFileSync(foreignFile, 'other goal')
    const [foreign] = await recordVersions(db, other, foreignRun.id, [foreignFile], 'background')
    const preview = await buildPacket(db, goalId, source.id)
    const smuggled = { ...request(preview), files: [{ versionId: foreign!.id, sha256: foreign!.sha256, changedSince: false }] }
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: smuggled })).rejects.toThrow(
      'A file in the preview no longer exists. Review again.',
    )
    expect(codex.callsOf('start')).toHaveLength(0)
  })

  it('a previewed version that no longer exists rejects the send and starts nothing', async () => {
    const source = await sourceRun()
    const preview = await buildPacket(db, goalId, source.id)
    const stale = { ...request(preview), files: [{ versionId: 'gone', sha256: preview.files[0]!.sha256, changedSince: false }] }
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: stale })).rejects.toThrow(
      'A file in the preview no longer exists. Review again.',
    )
    const mismatched = { ...request(preview), files: [{ versionId: preview.files[0]!.versionId, sha256: 'f'.repeat(64), changedSince: false }] }
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff: mismatched })).rejects.toThrow(/no longer exists/i)
    expect(codex.callsOf('start')).toHaveLength(0)
    expect(listForGoal(db, goalId)).toHaveLength(1)
  })

  it("a handoff from another goal's run is rejected", async () => {
    await sourceRun()
    const other = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' }).id
    const foreign = await sup.startRun(other, 'claude', msg('Elsewhere'), { folder: root })
    const handoff = { fromRunId: foreign.id, removed: { decisionIds: [], versionIds: [] }, decisions: [], questionIds: [], files: [] }
    await expect(sup.startRun(goalId, 'codex', msg('Finish it'), { handoff })).rejects.toThrow(/not a run of this goal/i)
  })

  it('same-provider new run sends no packet', async () => {
    const source = await sourceRun()
    const run = await sup.startRun(goalId, 'claude', msg('Another pass on the tiers'))
    expect(claude.callsOf('start')[1]!.firstMessage).toBe('Another pass on the tiers')
    expect(db.prepare('SELECT COUNT(*) AS n FROM handoffs').get()).toEqual({ n: 0 })
    const step = db.prepare('SELECT parent_step_id FROM steps WHERE id = ?').get(run.stepId) as { parent_step_id: string | null }
    expect(step.parent_step_id).toBeNull()
    expect(getRun(db, run.id)?.handedOffFrom).toBeNull()
    expect(source.handedOffFrom).toBeNull()
  })
})

describe('handoff preview waits for artifact scans', () => {
  it('the preview is built only after the goal scans in flight have recorded their files', async () => {
    const { HousekeeperJobs } = await import('../../src/main/housekeeper-jobs')
    const { previewHandoff } = await import('../../src/main/context/packet')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const jobs = new HousekeeperJobs(db, () => null, () => {}, {
      log: () => {},
      filesChanged: async () => {
        await gate
        return { paths: [file], truncated: false }
      },
    })
    // Its own adapter: the shared one also feeds the hookless supervisor from beforeEach.
    const own = new FakeAdapter('claude')
    const s = new RunSupervisor(db, { claude: own, codex, gemini: new FakeAdapter('gemini'), dot: new FakeAdapter('dot') }, () => {}, jobs)
    const run = await s.startRun(goalId, 'claude', msg('Draft the pricing tiers'), { folder: root })
    writeFileSync(file, 'tiers v1')
    own.emit(run.id, { type: 'turn.completed' })
    let built: HandoffPacket | null = null
    const pending = previewHandoff(db, goalId, run.id, jobs).then((p) => (built = p))
    await new Promise((r) => setImmediate(r))
    expect(built).toBeNull()
    release()
    await pending
    expect(built!.files.map((f) => f.path)).toEqual([realpathSync(file)])
  })

  it('rejects a source run that is not a run of the goal', async () => {
    const { previewHandoff } = await import('../../src/main/context/packet')
    const other = createGoal(db, { title: 'Other', icon: 'rocket', color: 'blue' }).id
    const foreign = await sup.startRun(other, 'claude', msg('x'), { folder: root })
    await expect(previewHandoff(db, goalId, foreign.id, { artifactsSettled: async () => {} })).rejects.toThrow(/not a run of this goal/)
  })
})
