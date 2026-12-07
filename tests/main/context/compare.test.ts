// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildOpinionPacket, buildReviewPacket } from '../../../src/main/context/compare'
import { dbPath } from '../../../src/main/paths'
import { currentVersions, recordVersions } from '../../../src/main/store/artifacts'
import { addCandidate, addOwn } from '../../../src/main/store/decisions'
import { openDb } from '../../../src/main/store/db'
import { createGoal } from '../../../src/main/store/goals'
import { appendEvent, createStepAndRun, setFilesTruncated, setGeneratedTitle, setUpdateLine } from '../../../src/main/store/runs'
import { renderOpinion } from '../../../src/shared/compareText'
import type { NormalizedEvent } from '../../../src/shared/types'

let root: string
let db: DatabaseSync
let goalId: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-cmp-pkt-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(dbPath())
  goalId = createGoal(db, { title: 'Pricing model', icon: 'rocket', color: 'blue' }).id
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

const none = { decisionIds: [], versionIds: [] }

function newRun(goal: string, instruction: string, userEvent?: Partial<Extract<NormalizedEvent, { type: 'message' }>>) {
  const run = createStepAndRun(db, { goalId: goal, instruction, action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root } as Parameters<typeof createStepAndRun>[1])
  appendEvent(db, run.id, { type: 'message', role: 'user', text: instruction, final: true, ...userEvent })
  return run
}
const answer = (runId: string, text: string) => appendEvent(db, runId, { type: 'message', role: 'assistant', text, final: true })

async function writeFile(goal: string, runId: string, name: string, body: string): Promise<string> {
  const path = join(root, name)
  writeFileSync(path, body)
  await recordVersions(db, goal, runId, [path], 'background')
  return path
}

describe('opinion packet', () => {
  it('withholds the answer', async () => {
    const run = newRun(goalId, 'Draft the tiers')
    answer(run.id, 'SENTINEL-ANSWER three tiers')
    addCandidate(db, { goalId, runId: run.id, text: 'SENTINEL-DECISION annual discount', evidence: [] })
    setUpdateLine(db, run.id, 'SENTINEL-LINE drafted tiers')
    setGeneratedTitle(db, run.id, 'SENTINEL-LINE title')
    await writeFile(goalId, run.id, 'sentinel-file.md', 'tiers')

    const packet = await buildOpinionPacket(db, goalId, run.id)
    expect(packet.withheld).toEqual({ answer: true, decisions: 1, files: 1 })
    expect(packet.question).toBe('Draft the tiers')
    const text = renderOpinion(packet, none, 'What do you think?')
    expect(text).not.toContain('SENTINEL-ANSWER')
    expect(text).not.toContain('SENTINEL-DECISION')
    expect(text).not.toContain('SENTINEL-LINE')
    expect(text).not.toContain('sentinel-file')
    expect(JSON.stringify(packet)).not.toContain('SENTINEL')
  })

  it('keeps decisions and files from other runs', async () => {
    const earlier = newRun(goalId, 'Earlier work')
    answer(earlier.id, 'earlier answer')
    addOwn(db, goalId, 'Three tiers, not four')
    addCandidate(db, { goalId, runId: earlier.id, text: 'Annual discount is 15%', evidence: [] })
    await writeFile(goalId, earlier.id, 'earlier.md', 'e')
    const run = newRun(goalId, 'Draft the tiers')
    answer(run.id, 'answer')

    const packet = await buildOpinionPacket(db, goalId, run.id)
    expect(packet.decisions.map((d) => d.text).sort()).toEqual(['Annual discount is 15%', 'Three tiers, not four'])
    expect(packet.files.map((f) => f.path.split('/').pop())).toEqual(['earlier.md'])
    expect(packet.withheld).toEqual({ answer: true, decisions: 0, files: 0 })
  })

  it('of a handoff run uses only the instruction', async () => {
    const run = newRun(goalId, 'Finish the tier table', {
      text: 'Finish the tier table\n\n<orbit_context>HANDOFF-CONTEXT</orbit_context>',
      handoff: { instruction: 'Finish the tier table', context: '<orbit_context>HANDOFF-CONTEXT</orbit_context>', items: 1 },
    })
    answer(run.id, 'done')
    const packet = await buildOpinionPacket(db, goalId, run.id)
    expect(packet.question).toBe('Finish the tier table')
    expect(JSON.stringify(packet)).not.toContain('HANDOFF-CONTEXT')
  })

  it('uses the last user message before the final answer', async () => {
    const run = newRun(goalId, 'First ask')
    answer(run.id, 'first answer')
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Follow-up ask', final: true })
    answer(run.id, 'second answer')
    expect((await buildOpinionPacket(db, goalId, run.id)).question).toBe('Follow-up ask')
  })

  it('does not use a user message after the final answer as the question', async () => {
    const run = newRun(goalId, 'The real ask')
    answer(run.id, 'the answer')
    appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Later chatter', final: true })
    expect((await buildOpinionPacket(db, goalId, run.id)).question).toBe('The real ask')
  })

  it('excludes another goal sharing the folder', async () => {
    const other = createGoal(db, { title: 'Other goal', icon: 'rocket', color: 'blue' }).id
    const otherRun = newRun(other, 'Other work')
    answer(otherRun.id, 'other answer')
    addOwn(db, other, 'OTHER-DECISION')
    await writeFile(other, otherRun.id, 'other.md', 'o')
    const run = newRun(goalId, 'Mine')
    answer(run.id, 'mine')

    const packet = await buildOpinionPacket(db, goalId, run.id)
    expect(JSON.stringify(packet)).not.toContain('OTHER')
    expect(packet.files).toEqual([])
    await expect(buildOpinionPacket(db, goalId, otherRun.id)).rejects.toThrow()
  })

  it('rejects a run without a final answer', async () => {
    const run = newRun(goalId, 'No answer yet')
    await expect(buildOpinionPacket(db, goalId, run.id)).rejects.toThrow(/answer/i)
  })
})

describe('opinion folder', () => {
  const tool = (runId: string, name: string, paths?: string[]) =>
    appendEvent(db, runId, { type: 'tool.started', name, summary: '', ...(paths ? { paths } : {}) })

  async function folderAfter(setup: (runId: string) => void): Promise<string> {
    const run = newRun(goalId, 'Ask')
    setup(run.id)
    answer(run.id, 'answer')
    return (await buildOpinionPacket(db, goalId, run.id)).folder
  }

  it('is the answered folder when the run only read', async () => {
    expect(await folderAfter((id) => {
      tool(id, 'Read')
      tool(id, 'Grep')
      tool(id, 'web search')
    })).toBe('answered')
  })

  it('is the answered folder when the run used no tools', async () => {
    expect(await folderAfter(() => {})).toBe('answered')
  })

  for (const name of ['Bash', 'command', 'shell', 'exec', 'apply_patch', 'fileChange', 'file change', 'mcp__fs__write', 'srv.tool', 'Task']) {
    it(`is fresh when the run used ${name}, which can write without a recorded version`, async () => {
      expect(await folderAfter((id) => tool(id, name))).toBe('fresh')
    })
  }

  it('is fresh when a tool event named paths the scan never recorded (a skipped dir)', async () => {
    expect(await folderAfter((id) => tool(id, 'Read', [join(root, 'node_modules', 'x.js')]))).toBe('fresh')
  })

  it("is fresh when one of the run's subagents wrote a file, though the run itself only read", async () => {
    expect(await folderAfter((id) => {
      tool(id, 'Read')
      appendEvent(db, id, { type: 'files.written', paths: [join(root, 'node_modules', 'x.js')] })
    })).toBe('fresh')
  })

  it('is fresh when the run\'s file walk was truncated', async () => {
    expect(await folderAfter((id) => setFilesTruncated(db, id))).toBe('fresh')
  })
})

describe('review packet', () => {
  it('of an answer carries the exact text', async () => {
    const run = newRun(goalId, 'Draft the tiers')
    const text = '  Exact <b>answer</b>\n\n  with spacing  '
    answer(run.id, text)
    const packet = await buildReviewPacket(db, goalId, { kind: 'answer', runId: run.id })
    expect(packet.answerText).toBe(text)
    expect(packet.requirement).toBe('Draft the tiers')
    expect(packet.file).toBeNull()
  })

  it('of a file carries path and hash', async () => {
    const run = newRun(goalId, 'Write tiers.md')
    await writeFile(goalId, run.id, 'tiers.md', 'tiers v1')
    const version = (await currentVersions(db, goalId, 'user'))[0]!
    const packet = await buildReviewPacket(db, goalId, { kind: 'file', versionId: version.id })
    expect(packet.file).toEqual({ versionId: version.id, path: version.path, sha256: version.sha256 })
    expect(packet.file!.path.endsWith('tiers.md')).toBe(true)
    expect(packet.requirement).toBe('Write tiers.md')
    expect(packet.answerText).toBeNull()
  })

  it('of a file uses the last user message at or before the turn that recorded it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1_000)
      const run = newRun(goalId, 'Write tiers.md')
      vi.setSystemTime(2_000)
      appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Now write prices.md', final: true })
      vi.setSystemTime(3_000)
      await writeFile(goalId, run.id, 'prices.md', 'Basic 10')
      vi.setSystemTime(4_000)
      appendEvent(db, run.id, { type: 'message', role: 'user', text: 'Later chatter', final: true })
      const version = (await currentVersions(db, goalId, 'user'))[0]!
      expect((await buildReviewPacket(db, goalId, { kind: 'file', versionId: version.id })).requirement).toBe('Now write prices.md')
    } finally {
      vi.useRealTimers()
    }
  })

  it('of a file from a handoff run uses only the instruction part of the message', async () => {
    const run = newRun(goalId, 'Write tiers.md', {
      text: 'Write tiers.md\n\n<orbit_context>HANDOFF-CONTEXT</orbit_context>',
      handoff: { instruction: 'Write tiers.md', context: '<orbit_context>HANDOFF-CONTEXT</orbit_context>', items: 1 },
    })
    await writeFile(goalId, run.id, 'tiers.md', 'tiers')
    const version = (await currentVersions(db, goalId, 'user'))[0]!
    const packet = await buildReviewPacket(db, goalId, { kind: 'file', versionId: version.id })
    expect(packet.requirement).toBe('Write tiers.md')
    expect(JSON.stringify(packet)).not.toContain('HANDOFF-CONTEXT')
  })

  it('of a file falls back to the instruction when no user message precedes the version', async () => {
    const run = createStepAndRun(db, { goalId, instruction: 'Write tiers.md', action: null, provider: 'claude', model: 'm', effort: null, permissionProfile: 'auto', folder: root })
    await writeFile(goalId, run.id, 'tiers.md', 'tiers')
    const version = (await currentVersions(db, goalId, 'user'))[0]!
    expect((await buildReviewPacket(db, goalId, { kind: 'file', versionId: version.id })).requirement).toBe('Write tiers.md')
  })

  it('rejects a file version of another goal', async () => {
    const other = createGoal(db, { title: 'Other goal', icon: 'rocket', color: 'blue' }).id
    const otherRun = newRun(other, 'Other')
    await writeFile(other, otherRun.id, 'o.md', 'o')
    const v = (await currentVersions(db, other, 'user'))[0]!
    await expect(buildReviewPacket(db, goalId, { kind: 'file', versionId: v.id })).rejects.toThrow()
  })
})
