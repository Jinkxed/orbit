// @vitest-environment node
// A plain yes or no typed in a session's composer answers what the session waits on, as a click would.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { managedRequests, type Pending, proposeStart, startProposals } from '../../src/main/managedRequests'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { createRun, listOpenPendingForRun, openPending, setRunStopping } from '../../src/main/store/runs'
import { answerTyped, plainAnswer, type TypedAnswerDeps } from '../../src/main/typedAnswers'
import type { Run } from '../../src/shared/types'

describe('plainAnswer', () => {
  it('reads a message that is only an approval as approve', () => {
    for (const text of ['yes', 'Yes!', 'y', 'yep', 'ok', 'do it', 'Go ahead.', 'yes, do it', 'yes please', 'approve', 'Sounds good, thanks', 'LGTM', 'go for it 👍', 'Yes \u2014 go ahead'])
      expect(plainAnswer(text), text).toBe('approve')
  })

  it('reads a message that is only a refusal as refuse', () => {
    for (const text of ['no', 'No.', 'nope', 'cancel', 'Cancel it', "don't", 'don’t do it', 'no thanks', 'not now', 'never mind', 'dismiss'])
      expect(plainAnswer(text), text).toBe('refuse')
  })

  it('reads anything more, or both at once, as neither', () => {
    for (const text of ['', '   ', 'yes but at 7 instead', 'no, rename it first', 'yes no', 'do it in the other project', 'what does it do?',
      'Approve the schedule and also check the logs', 'yes yes yes yes yes yes yes yes yes', 'stop'])
      expect(plainAnswer(text), text).toBeNull()
  })
})

describe('answerTyped', () => {
  let root: string
  let db: DatabaseSync
  let run: Run
  let deps: TypedAnswerDeps & { answerManaged: ReturnType<typeof vi.fn>; answerPending: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-typed-'))
    process.env['ORBIT_HOME'] = root
    db = openDb(dbPath())
    run = createRun(db, { instruction: 'Fix the export', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: root, status: 'running' })
    deps = { db, answerManaged: vi.fn(async () => {}), answerPending: vi.fn(async () => ({ ok: true as const })) }
  })
  afterEach(() => {
    db.close()
    delete process.env['ORBIT_HOME']
    rmSync(root, { recursive: true, force: true })
  })

  const approval = (id: string) => openPending(db, run.id, { providerRequestId: id, kind: 'approval', prompt: { tool_name: 'Bash', input: { command: 'pnpm test' } } })
  const propose = () => proposeStart(db, run.id, { provider: 'codex', model: 'GPT-6.2 Astra', folder: join(root, 'notes'), task: 'Review the notes.' }, 60_000)

  it('sends anything on when nothing waits on the user', async () => {
    await expect(answerTyped(deps, run.id, 'yes')).resolves.toBe(false)
    expect(deps.answerPending).not.toHaveBeenCalled()
  })

  it('a bare yes answers every request at once: each tool approval, each start proposal', async () => {
    const first = approval('call-1')
    const second = approval('call-2')
    const starts = [propose(), propose()]
    expect(startProposals(db, run.id)).toHaveLength(2)
    await expect(answerTyped(deps, run.id, 'Yes, go ahead')).resolves.toBe(true)
    expect(deps.answerPending.mock.calls).toEqual([
      [first.id, { kind: 'approval', decision: 'accept' }],
      [second.id, { kind: 'approval', decision: 'accept' }],
    ])
    await expect(Promise.all(starts)).resolves.toEqual(['accepted', 'accepted'])
    expect(startProposals(db, run.id)).toEqual([])
  })

  it('a plain no declines them', async () => {
    const pending = approval('call-1')
    const start = propose()
    await expect(answerTyped(deps, run.id, 'no thanks')).resolves.toBe(true)
    expect(deps.answerPending).toHaveBeenCalledWith(pending.id, { kind: 'approval', decision: 'decline' })
    await expect(start).resolves.toBe('dismissed')
  })

  const stageManaged = () => managedRequests(db).set(run.id, { view: { id: 'request-1' }, expiresAt: Date.now() + 60_000 } as Pending)

  it('answers the managed request first, so one Orbit refuses leaves the rest unanswered', async () => {
    stageManaged()
    approval('call-1')
    const start = propose()
    deps.answerManaged.mockRejectedValueOnce(new Error('The project or agent changed. Request the action again.'))
    await expect(answerTyped(deps, run.id, 'yes')).rejects.toThrow('changed')
    expect(deps.answerManaged).toHaveBeenCalledWith(run.id, 'request-1', true)
    expect(deps.answerPending).not.toHaveBeenCalled()
    expect(startProposals(db, run.id)).toHaveLength(1)
    void start
  })

  it('answers nothing while the run stops, and sends the message on', async () => {
    approval('call-1')
    setRunStopping(db, run.id, true)
    await expect(answerTyped(deps, run.id, 'yes')).resolves.toBe(false)
    expect(deps.answerPending).not.toHaveBeenCalled()
  })

  it('sends the message on when every request ended before the answer reached it', async () => {
    approval('call-1')
    deps.answerPending.mockResolvedValueOnce({ ok: false, reason: 'expired' })
    await expect(answerTyped(deps, run.id, 'yes')).resolves.toBe(false)
  })

  it('leaves everything to the panel when a message says more, or a question waits beside them', async () => {
    void propose()
    await expect(answerTyped(deps, run.id, 'yes, but in the docs folder')).resolves.toBe(false)
    openPending(db, run.id, { providerRequestId: 'ask-1', kind: 'question', prompt: { questions: [{ question: 'Which folder?', options: [] }] } })
    await expect(answerTyped(deps, run.id, 'yes')).resolves.toBe(false)
    expect(startProposals(db, run.id)).toHaveLength(1)
    expect(listOpenPendingForRun(db, run.id)).toHaveLength(1)
    expect(deps.answerPending).not.toHaveBeenCalled()
  })
})
