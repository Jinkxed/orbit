// @vitest-environment node
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DotMirror } from '../../../../src/main/providers/dot/mirror'
import type { DotMessage } from '../../../../src/main/providers/dot/types'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-mirror-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const msg = (id: string, createdAt: string, over: Partial<DotMessage> = {}): DotMessage => ({ id, createdAt, authorId: 'member-1', text: id, attachments: [], ...over })

describe('DotMirror', () => {
  it('keeps the room in <dataRoot>/dot/<room>.jsonl, owner-only', async () => {
    const mirror = new DotMirror(root, 'room-1')
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z')])
    expect(mirror.path).toBe(join(root, 'dot', 'room-1.jsonl'))
    expect(statSync(mirror.path).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'dot')).mode & 0o777).toBe(0o700)
  })

  it('narrows a mirror file that has wider access', async () => {
    mkdirSync(join(root, 'dot'), { mode: 0o755 })
    const path = join(root, 'dot', 'room-1.jsonl')
    writeFileSync(path, '')
    chmodSync(path, 0o644)
    await new DotMirror(root, 'room-1').append([msg('a', '2026-11-01T09:00:00.000Z')])
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'dot')).mode & 0o777).toBe(0o700)
  })

  it('refuses a room id that is not a plain id', () => {
    expect(() => new DotMirror(root, '../escape')).toThrow('Not a dot room id')
    expect(() => new DotMirror(root, '')).toThrow('Not a dot room id')
  })

  it('reads back in room order: created, then id', async () => {
    const mirror = new DotMirror(root, 'room-1')
    await mirror.append([msg('c', '2026-11-01T09:02:00.000Z'), msg('b', '2026-11-01T09:00:00.000Z'), msg('a', '2026-11-01T09:00:00.000Z')])
    expect((await mirror.read()).map((m) => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('appends only what is new or changed, and keeps the newest version of each message', async () => {
    const mirror = new DotMirror(root, 'room-1')
    const a1 = msg('a', '2026-11-01T09:00:00.000Z', { updatedAt: '2026-11-01T09:00:00.000Z' })
    const a2 = { ...a1, text: 'edited', updatedAt: '2026-11-01T10:00:00.000Z' }
    expect(await mirror.append([a1])).toEqual([a1])
    expect(await mirror.append([a1])).toEqual([])
    expect(await mirror.append([a2])).toEqual([a2])
    // An older version than the mirror's is not written.
    expect(await mirror.append([a1])).toEqual([])
    // A change with the same time (a task attached) is a new version.
    const a3 = { ...a2, taskId: 'task-1' }
    expect(await mirror.append([a3])).toEqual([a3])
    expect(readFileSync(mirror.path, 'utf8').trim().split('\n')).toHaveLength(3)
    // A fresh mirror on the same file reads the same.
    expect(await new DotMirror(root, 'room-1').read()).toEqual([a3])
  })

  it('keeps its read until an append changes it, and its newest message as messages come, change and go', async () => {
    const mirror = new DotMirror(root, 'room-1')
    expect(await mirror.newest()).toBeNull()
    await mirror.append([msg('b', '2026-11-01T09:01:00.000Z'), msg('a', '2026-11-01T09:00:00.000Z')])
    const read = await mirror.read()
    expect(await mirror.read()).toBe(read)
    expect((await mirror.newest())?.id).toBe('b')
    // An older message, or one already there, leaves the newest; a newer one becomes it.
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z')])
    expect(await mirror.read()).toBe(read)
    await mirror.append([msg('c', '2026-11-01T09:02:00.000Z')])
    expect(await mirror.read()).not.toBe(read)
    expect((await mirror.newest())?.id).toBe('c')
    // A new version of the newest is the newest; the newest deleted leaves the one before.
    await mirror.append([msg('c', '2026-11-01T09:02:00.000Z', { text: 'edited', updatedAt: '2026-11-01T10:00:00.000Z' })])
    expect(await mirror.newest()).toMatchObject({ id: 'c', text: 'edited' })
    await mirror.append([msg('c', '2026-11-01T09:02:00.000Z', { updatedAt: '2026-11-01T11:00:00.000Z', deleted: true })])
    expect((await mirror.newest())?.id).toBe('b')
    // A fresh mirror on the file finds the same.
    expect((await new DotMirror(root, 'room-1').newest())?.id).toBe('b')
  })

  it('drops deleted messages on read', async () => {
    const mirror = new DotMirror(root, 'room-1')
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z'), msg('b', '2026-11-01T09:01:00.000Z')])
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z', { updatedAt: '2026-11-02T00:00:00.000Z', deleted: true })])
    expect((await mirror.read()).map((m) => m.id)).toEqual(['b'])
    expect(await mirror.has('a')).toBe(true)
  })

  it('records the room start', async () => {
    const mirror = new DotMirror(root, 'room-1')
    expect(await mirror.roomStart()).toBeNull()
    await mirror.markRoomStart('a')
    await mirror.markRoomStart('a')
    expect(await new DotMirror(root, 'room-1').roomStart()).toBe('a')
    expect(readFileSync(mirror.path, 'utf8')).toBe('{"roomStart":"a"}\n')
  })

  it('records which member is the dot and which the owner, once, for a later read', async () => {
    const mirror = new DotMirror(root, 'room-1')
    expect(await mirror.members()).toBeNull()
    await mirror.markMembers({ dotMemberId: 'dot-1', ownerMemberId: 'owner-1' })
    await mirror.markMembers({ dotMemberId: 'dot-1', ownerMemberId: 'owner-1' })
    expect(readFileSync(mirror.path, 'utf8')).toBe('{"members":{"dot":"dot-1","owner":"owner-1"}}\n')
    expect(await new DotMirror(root, 'room-1').members()).toEqual({ dot: 'dot-1', owner: 'owner-1' })
    // A room that names no owner records the dot alone, and the messages read back as ever.
    await mirror.markMembers({ dotMemberId: 'dot-2' })
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z')])
    const again = new DotMirror(root, 'room-1')
    expect(await again.members()).toEqual({ dot: 'dot-2' })
    expect((await again.read()).map((m) => m.id)).toEqual(['a'])
  })

  it('records what was read of each delegated task, only when it changed, and reads it back beside the messages', async () => {
    const mirror = new DotMirror(root, 'room-1')
    const task = { id: 't1', title: 'Fix the build', status: 'running' as const, updatedAt: '2026-11-01T09:05:00.000Z' }
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z')])
    await mirror.markTask(task)
    await mirror.markTask({ ...task })
    await mirror.markTask({ ...task, status: 'done', updatedAt: '2026-11-01T09:30:00.000Z' })
    expect(readFileSync(mirror.path, 'utf8').trim().split('\n')).toHaveLength(3)
    const again = new DotMirror(root, 'room-1')
    expect([...(await again.tasks()).values()]).toEqual([{ ...task, status: 'done', updatedAt: '2026-11-01T09:30:00.000Z' }])
    expect((await again.read()).map((m) => m.id)).toEqual(['a'])
    // A task line with a status Orbit does not know is skipped, not misread.
    appendFileSync(mirror.path, `${JSON.stringify({ task: { id: 't2', status: 'paused', updatedAt: '2026-11-01T09:00:00.000Z' } })}\n`)
    expect([...(await new DotMirror(root, 'room-1').tasks()).keys()]).toEqual(['t1'])
  })

  it('reads past a line a crash cut short, and starts the next line on its own', async () => {
    const mirror = new DotMirror(root, 'room-1')
    await mirror.append([msg('a', '2026-11-01T09:00:00.000Z')])
    appendFileSync(mirror.path, '{"id":"b","creat')
    const again = new DotMirror(root, 'room-1')
    expect((await again.read()).map((m) => m.id)).toEqual(['a'])
    await again.append([msg('c', '2026-11-01T09:02:00.000Z')])
    expect((await new DotMirror(root, 'room-1').read()).map((m) => m.id)).toEqual(['a', 'c'])
  })

  it('writes appends made together one after another, each judged by what the ones before it wrote', async () => {
    const mirror = new DotMirror(root, 'room-1')
    const first = msg('a', '2026-11-01T09:00:00.000Z')
    const edited = { ...first, text: 'a, edited', updatedAt: '2026-11-01T09:05:00.000Z' }
    // The same message twice, then the edit, then the first version again (late, from an older page), all at once:
    // only the first copy and the edit are new when their turn comes.
    const answers = await Promise.all([mirror.append([first]), mirror.append([first]), mirror.append([edited]), mirror.append([first])])
    expect(answers).toEqual([[first], [], [edited], []])
    const lines = readFileSync(mirror.path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as DotMessage)
    expect(lines).toEqual([first, edited])
    expect(await new DotMirror(root, 'room-1').read()).toEqual([edited])
  })
})
