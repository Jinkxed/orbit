// @vitest-environment node
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DotMirror } from '../../../../src/main/providers/dot/mirror'
import { confirmationOpen, dotSource, parseDotThread, readDotRecord } from '../../../../src/main/providers/dot/source'
import type { DotMessage } from '../../../../src/main/providers/dot/types'
import type { RecordLine } from '../../../../src/main/outside/thread/tail'

const DOT = 'member-dot'
const OWNER = 'member-owner'
const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 9, i)).toISOString()
const msg = (id: string, i: number, authorId: string, over: Partial<DotMessage> = {}): DotMessage => ({ id, createdAt: at(i), authorId, text: `text ${id}`, attachments: [], ...over })
const lines = (...values: unknown[]): RecordLine[] => values.map((v, i) => ({ text: JSON.stringify(v), offset: i * 100 }))
const members = { members: { dot: DOT, owner: OWNER } }

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-source-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('parseDotThread', () => {
  it("maps the owner's messages to what Chad sent and the dot's to its answers, in room order", () => {
    const { items, taskCalls } = parseDotThread(lines(members, msg('b', 2, DOT, { text: '**Booked.**' }), msg('a', 1, OWNER, { text: 'Book a table' })))
    expect(items).toEqual([
      { kind: 'user', id: 'a', text: 'Book a table', at: at(1) },
      { kind: 'assistant', id: 'b', text: '**Booked.**', at: at(2) },
    ])
    expect(taskCalls).toEqual([])
  })

  it('keeps the newest version of each message, a later line winning a tie, so a changed message shows once', () => {
    const v1 = msg('a', 1, DOT, { text: 'draft', updatedAt: at(1) })
    const v2 = { ...v1, text: 'final', updatedAt: at(5) }
    const tie = { ...v2, text: 'final, read again' }
    const older = { ...v1, text: 'stale page' }
    expect(parseDotThread(lines(members, v1, v2, older)).items).toEqual([{ kind: 'assistant', id: 'a', text: 'final', at: at(1) }])
    expect(parseDotThread(lines(members, v1, v2, tie)).items.map((i) => (i as { text: string }).text)).toEqual(['final, read again'])
  })

  it('drops a deleted message, even when an earlier version of it was not', () => {
    const kept = msg('a', 1, OWNER)
    const gone = msg('b', 2, DOT)
    const items = parseDotThread(lines(members, kept, gone, { ...gone, deleted: true, updatedAt: at(9) })).items
    expect(items.map((i) => i.id)).toEqual(['a'])
  })

  it('shows files as chips by name on either side, and a task as no file', () => {
    const items = parseDotThread(
      lines(
        members,
        msg('a', 1, OWNER, { text: 'See this', attachments: [{ kind: 'file', name: 'Agenda.pdf' }] }),
        msg('b', 2, DOT, { text: '', attachments: [{ kind: 'file' }, { kind: 'task', threadId: 't1' }] }),
      ),
    ).items
    expect(items).toEqual([
      { kind: 'user', id: 'a', text: 'See this', at: at(1), files: ['Agenda.pdf'] },
      { kind: 'assistant', id: 'b', text: '', at: at(2), files: ['file'] },
    ])
  })

  it('shows a message that only starts a task as a line naming the task and how it stands, once that is known', () => {
    const task = { kind: 'thread', threadId: 't1' }
    const startedOnly = msg('a', 1, DOT, { text: '', attachments: [task] })
    // Before the task is read: the line says only that one started.
    expect(parseDotThread(lines(members, startedOnly)).items).toEqual([{ kind: 'assistant', id: 'a', text: 'Started a task', at: at(1) }])
    const items = parseDotThread(
      lines(
        members,
        startedOnly,
        { task: { id: 't1', title: 'Fix the flaky upload test', status: 'running', updatedAt: at(2) } },
        // Two tasks on one message read as a line each; one never read says only that it started.
        msg('b', 2, DOT, { text: '', attachments: [{ kind: 'thread', threadId: 't2' }], taskId: 't3' }),
        { task: { id: 't3', title: 'Draft the notes', status: 'done', updatedAt: at(3) } },
        // A message with text keeps its text; one with a file shows its file.
        msg('c', 3, DOT, { text: 'On it.', attachments: [task] }),
        msg('d', 4, DOT, { text: '', attachments: [task, { kind: 'file', name: 'log.txt' }] }),
      ),
    ).items
    expect(items).toEqual([
      { kind: 'assistant', id: 'a', text: 'Started a task: Fix the flaky upload test (running)', at: at(1) },
      { kind: 'assistant', id: 'b', text: 'Started a task: Draft the notes (done)\nStarted a task', at: at(2) },
      { kind: 'assistant', id: 'c', text: 'On it.', at: at(3) },
      { kind: 'assistant', id: 'd', text: '', at: at(4), files: ['log.txt'] },
    ])
  })

  it("shows a confirmation's question after its message, and how it stands once settled", () => {
    const items = parseDotThread(
      lines(
        members,
        msg('a', 1, DOT, { text: 'I drafted it.', confirmation: { status: 'pending', params: { message: 'Send the draft to Sam?' } } }),
        msg('b', 2, DOT, { text: '', confirmation: { status: 'accepted', params: { message: 'Book it?' } } }),
      ),
    ).items
    expect(items.map((i) => (i as { text: string }).text)).toEqual(['I drafted it.\n\nSend the draft to Sam?', 'Book it? (accepted)'])
  })

  it('shows a message from no member as a notice, and skips lines that are not messages', () => {
    const items = parseDotThread([...lines(members, { roomStart: 'a' }, msg('a', 1, '', { text: 'Pip joined' })), { text: '{"cut', offset: 999 }]).items
    expect(items).toEqual([{ kind: 'notice', id: 'a', text: 'Pip joined', at: at(1) }])
  })

  it('reads every member other than the dot as the owner when the room names no owner', () => {
    const items = parseDotThread(lines({ members: { dot: DOT } }, msg('a', 1, 'someone'), msg('b', 2, DOT))).items
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant'])
  })
})

describe('confirmationOpen', () => {
  it('is open while pending or unsaid, and settled otherwise', () => {
    expect(confirmationOpen({ status: 'pending' })).toBe(true)
    expect(confirmationOpen({})).toBe(true)
    expect(confirmationOpen('odd')).toBe(true)
    for (const status of ['accepted', 'declined', 'expired', 'cancelled']) expect(confirmationOpen({ status })).toBe(false)
  })
})

describe('readDotRecord and the dot source', () => {
  it("reads the mirror whole, as the sync wrote it, and again once it changed", async () => {
    const mirror = new DotMirror(root, 'room-1')
    await mirror.markMembers({ dotMemberId: DOT, ownerMemberId: OWNER })
    await mirror.append([msg('a', 1, OWNER), msg('b', 2, DOT, { text: 'first', updatedAt: at(2) })])
    const first = await readDotRecord(mirror.path)
    expect(first!.thread.items.map((i) => [i.kind, (i as { text: string }).text])).toEqual([
      ['user', 'text a'],
      ['assistant', 'first'],
    ])
    expect(first!.tasks).toBeNull()
    expect(await readDotRecord(mirror.path)).toBe(first)
    await mirror.append([msg('b', 2, DOT, { text: 'changed', updatedAt: at(8) })])
    expect((await readDotRecord(mirror.path))!.thread.items.map((i) => (i as { text: string }).text)).toEqual(['text a', 'changed'])
  })

  it('reads on from where it stopped once the mirror grew, and from the start once it was replaced or cut short', async () => {
    const path = join(root, 'room.jsonl')
    const line = (v: unknown) => `${JSON.stringify(v)}\n`
    writeFileSync(path, line(members) + line(msg('a', 1, OWNER)))
    expect((await readDotRecord(path))!.thread.items.map((i) => i.id)).toEqual(['a'])
    // Grown: only the new line is read (the old bytes, changed in place here, are not read again), and the members and
    // message 'a' are still known.
    writeFileSync(path, line(members) + line(msg('a', 1, OWNER, { text: 'TEXT A' })) + line(msg('b', 2, DOT)))
    expect((await readDotRecord(path))!.thread.items.map((i) => [i.id, i.kind, (i as { text: string }).text])).toEqual([
      ['a', 'user', 'text a'],
      ['b', 'assistant', 'text b'],
    ])
    // Replaced by a file of its own: nothing of the old one stays.
    rmSync(path)
    writeFileSync(path, line(members) + line(msg('c', 3, DOT)))
    expect((await readDotRecord(path))!.thread.items.map((i) => i.id)).toEqual(['c'])
    // Cut short in place: read from the start again.
    writeFileSync(path, line(msg('d', 4, OWNER)))
    expect((await readDotRecord(path))!.thread.items.map((i) => i.id)).toEqual(['d'])
  })

  it('reads a large mirror whole: a message changed long after it was first written shows once, changed', async () => {
    const path = join(root, 'big.jsonl')
    const filler = 'x'.repeat(4000)
    writeFileSync(path, `${JSON.stringify(members)}\n${JSON.stringify(msg('first', 0, DOT, { text: 'v1', updatedAt: at(0) }))}\n`)
    // Past readThreadRecord's folding size, so a folded read would keep the first version.
    for (let i = 1; i <= 1500; i++) appendFileSync(path, `${JSON.stringify(msg(`m${i}`, i, i % 2 ? DOT : OWNER, { text: filler }))}\n`)
    appendFileSync(path, `${JSON.stringify(msg('first', 0, DOT, { text: 'v2', updatedAt: at(2000) }))}\n`)
    const items = (await readDotRecord(path))!.thread.items
    expect(items).toHaveLength(1501)
    expect(items.filter((i) => i.id === 'first').map((i) => (i as { text: string }).text)).toEqual(['v2'])
  })

  it('is null for a mirror that is not there', async () => {
    expect(await readDotRecord(join(root, 'none.jsonl'))).toBeNull()
  })

  it("names the mirror as the dot's record, refuses a ref that is no room id, and lists nothing", async () => {
    const source = dotSource({ dataRoot: root, readHistory: async () => null })
    expect(await source.recordPath('room-1')).toBeNull()
    await new DotMirror(root, 'room-1').append([msg('a', 1, OWNER)])
    expect(await source.recordPath('room-1')).toBe(join(root, 'dot', 'room-1.jsonl'))
    await expect(source.recordPath('../x')).rejects.toThrow('Not a dot room id')
    expect(await source.list(0, {})).toEqual([])
    expect(source.folders()).toEqual([])
    expect(source.open({ nativeRef: 'room-1', desktopSessionId: null, startedIn: null })).toEqual({ url: null, resume: null })
    expect(source.readRecord).toBe(readDotRecord)
  })
})
