import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findRollout, ROLLOUT_TAIL_BYTES, rolloutTurnOpen } from '../../../src/main/providers/codex/rollout'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-rollout-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const event = (type: string) => JSON.stringify({ timestamp: '2026-11-30T15:11:27.000Z', type: 'event_msg', payload: { type } })
const item = (text: string) => JSON.stringify({ timestamp: '2026-11-30T15:11:28.000Z', type: 'response_item', payload: { type: 'message', text } })
const write = (lines: string[]) => {
  const path = join(dir, 'rollout.jsonl')
  writeFileSync(path, lines.join('\n') + '\n')
  return path
}

describe('rolloutTurnOpen', () => {
  it('a turn started with no end since is open (another process is running it)', async () => {
    expect(await rolloutTurnOpen(write([event('task_started'), event('task_complete'), event('task_started'), item('working'), event('token_count')]))).toBe(true)
  })

  it('a turn that completed or was aborted is not open', async () => {
    expect(await rolloutTurnOpen(write([event('task_started'), item('done'), event('task_complete')]))).toBe(false)
    expect(await rolloutTurnOpen(write([event('task_started'), item('stopped'), event('turn_aborted')]))).toBe(false)
  })

  it('reads only the tail: a turn whose output fills the tail is still open, and a cut first line is skipped', async () => {
    const filler = item('x'.repeat(4096))
    const lines = [event('task_started'), ...Array.from({ length: Math.ceil((ROLLOUT_TAIL_BYTES * 1.5) / filler.length) }, () => filler)]
    expect(await rolloutTurnOpen(write(lines))).toBe(true)
    expect(await rolloutTurnOpen(write([event('task_started'), ...lines.slice(1), event('task_complete')]))).toBe(false)
  })

  it('a small file with no lifecycle event, or no file, is not open', async () => {
    expect(await rolloutTurnOpen(write([item('session meta only')]))).toBe(false)
    expect(await rolloutTurnOpen(join(dir, 'missing.jsonl'))).toBe(false)
  })
})

describe('findRollout', () => {
  const ID = '019a0000-0000-7000-8000-000000000007'
  const place = (...parts: string[]): string => {
    mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true })
    const path = join(dir, ...parts)
    writeFileSync(path, event('task_started') + '\n')
    return path
  }

  it('finds a thread rollout by the id its file name ends with, in the dated sessions folders', async () => {
    place('sessions', '2026', '11', '29', 'rollout-2026-11-29T09-00-00-019a0000-0000-7000-8000-000000000008.jsonl')
    const path = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(path)
  })

  it('finds an archived rollout too', async () => {
    const path = place('archived_sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(path)
  })

  it('looks again when a remembered rollout moved (archived since)', async () => {
    const live = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(live)
    unlinkSync(live)
    const archived = place('archived_sessions', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout(ID, { CODEX_HOME: dir })).toBe(archived)
  })

  it('remembers a miss for 2 seconds, then searches again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const id = '019a0000-0000-7000-8000-0000000000aa'
      expect(await findRollout(id, { CODEX_HOME: dir })).toBeNull()
      const path = place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${id}.jsonl`)
      vi.advanceTimersByTime(1_999)
      expect(await findRollout(id, { CODEX_HOME: dir })).toBeNull()
      vi.advanceTimersByTime(1)
      expect(await findRollout(id, { CODEX_HOME: dir })).toBe(path)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is null for an unknown thread, a missing home, or an id that is not a plain token', async () => {
    place('sessions', '2026', '11', '30', `rollout-2026-11-30T10-00-00-${ID}.jsonl`)
    expect(await findRollout('019a0000-0000-7000-8000-0000000000ff', { CODEX_HOME: dir })).toBeNull()
    expect(await findRollout(ID, { CODEX_HOME: join(dir, 'none') })).toBeNull()
    expect(await findRollout('../x', { CODEX_HOME: dir })).toBeNull()
    expect(await findRollout('', { CODEX_HOME: dir })).toBeNull()
  })
})
