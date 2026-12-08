// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOT_TASK_POLL_MAX_MS, DOT_TASK_POLL_MS, DotTasks } from '../../../src/main/dot/tasks'
import { DotMirror } from '../../../src/main/providers/dot/mirror'
import { DotError, type DotMessage, type DotTask } from '../../../src/main/providers/dot/types'
import { deferred } from '../../deferred'
import { handClock } from './handClock'
import { waitUntil } from '../../processes'

const ROOM = 'room-1'
const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 9, i)).toISOString()
/** A message of the dot's that starts task `id` the way ChatGPT carries it: an attachment of kind thread, no text. */
const started = (msgId: string, i: number, taskId: string): DotMessage => ({
  id: msgId,
  createdAt: at(i),
  authorId: 'dot-member',
  text: '',
  attachments: [{ kind: 'thread', threadId: taskId }],
})

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-dot-tasks-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Tasks over a real mirror, a fake task endpoint answering from `statuses` (an Error to fail), and a hand clock. */
function setup(statuses: Record<string, DotTask['status'] | Error>) {
  const mirror = new DotMirror(root, ROOM)
  const reads: string[] = []
  const errors: (string | null)[] = []
  let changes = 0
  const { clock, advance, pending, dueIn } = handClock(Date.UTC(2026, 10, 1, 10))
  const tasks = new DotTasks({
    api: {
      task: async (id) => {
        reads.push(id)
        const s = statuses[id]
        if (s instanceof Error) throw s
        if (!s) throw new DotError('GET v1/threads/{thread}', 'HTTP 404', 404)
        return { id, title: `Task ${id}`, status: s, updatedAt: at(30) }
      },
    },
    mirror,
    onChange: () => changes++,
    onError: (m) => errors.push(m),
    clock,
  })
  return { mirror, tasks, reads, errors, changes: () => changes, advance, pending, dueIn }
}

describe('DotTasks', () => {
  it('turns each running task into an agent job titled from the task, started when its message came', async () => {
    const t = setup({ t1: 'running', t2: 'done', t3: 'needs-input' })
    await t.mirror.append([started('m1', 1, 't1'), started('m2', 2, 't2'), { ...started('m3', 3, 't3'), taskId: 't3' }])
    await t.tasks.scan()
    expect([...t.tasks.ids()].sort()).toEqual(['t1', 't2', 't3'])
    const now = new Date(Date.UTC(2026, 10, 1, 10)).toISOString()
    expect(t.tasks.jobs()).toEqual([
      { id: 't1', kind: 'agent', name: 'Task t1', startedAt: at(1), activity: { tool: null, text: 'Running', at: now } },
      { id: 't3', kind: 'agent', name: 'Task t3', startedAt: at(3), activity: { tool: null, text: 'Needs input', at: now } },
    ])
    expect(t.changes()).toBe(1)
    expect(t.errors).toEqual([])
  })

  it('reads a running task again 30 s after it changed, twice as long each time it reads the same, and stops once it ended', async () => {
    const statuses: Record<string, DotTask['status']> = { t1: 'queued' }
    const t = setup(statuses)
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    expect(t.reads).toEqual(['t1'])
    expect(t.dueIn()).toBe(DOT_TASK_POLL_MS)
    statuses['t1'] = 'running'
    await t.advance(DOT_TASK_POLL_MS)
    expect(t.reads).toEqual(['t1', 't1'])
    expect(t.tasks.jobs()[0]?.activity?.text).toBe('Running')
    // Changed: 30 s again. Then the same each time: no broadcast, and the wait doubles up to its cap.
    expect(t.dueIn()).toBe(DOT_TASK_POLL_MS)
    const before = t.changes()
    const waits: number[] = []
    for (let i = 0; i < 7; i++) {
      await t.advance(t.dueIn())
      waits.push(t.dueIn())
    }
    expect(waits).toEqual([2, 4, 8, 16, 20, 20, 20].map((n) => n * DOT_TASK_POLL_MS))
    expect(t.changes()).toBe(before)
    statuses['t1'] = 'done'
    await t.advance(t.dueIn())
    expect(t.tasks.jobs()).toEqual([])
    expect(t.pending()).toBe(0)
    const reads = t.reads.length
    await t.advance(10 * DOT_TASK_POLL_MAX_MS)
    expect(t.reads).toHaveLength(reads)
    // Recorded: a fresh mirror (the next launch) knows it ended, and reads nothing.
    expect((await new DotMirror(root, ROOM).tasks()).get('t1')).toMatchObject({ status: 'done', title: 'Task t1' })
    const next = setup({})
    await next.tasks.scan()
    expect(next.reads).toEqual([])
  })

  it('a mirror change reads only the tasks not read yet, never a running one before its wait is up', async () => {
    const t = setup({ t1: 'running', t2: 'running' })
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    expect(t.reads).toEqual(['t1'])
    await t.mirror.append([started('m2', 2, 't2')])
    await t.tasks.scan()
    // A change with no new task reads nothing.
    await t.mirror.append([{ ...started('m3', 3, 't1'), text: 'still on it' }])
    await t.tasks.scan()
    expect(t.reads).toEqual(['t1', 't2'])
    await t.advance(DOT_TASK_POLL_MS)
    expect(t.reads.slice(2).sort()).toEqual(['t1', 't2'])
  })

  it('a new task in the room is read when the mirror changes, after the others ended', async () => {
    const t = setup({ t1: 'done', t2: 'running' })
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    expect(t.pending()).toBe(0)
    await t.mirror.append([started('m2', 2, 't2')])
    await t.tasks.scan()
    expect(t.reads).toEqual(['t1', 't2'])
    expect(t.tasks.jobs().map((j) => j.id)).toEqual(['t2'])
  })

  it('says a failed read once per task and reason, waits longer while every read fails, and clears once reads work', async () => {
    const statuses: Record<string, DotTask['status'] | Error> = { t1: new DotError('GET v1/threads/{thread}', 'HTTP 503', 503) }
    const t = setup(statuses)
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    expect(t.errors).toEqual(['Orbit could not read a task your dot started: GET v1/threads/{thread}: HTTP 503'])
    expect(t.dueIn()).toBe(2 * DOT_TASK_POLL_MS)
    await t.advance(2 * DOT_TASK_POLL_MS)
    expect(t.errors).toHaveLength(1)
    expect(t.dueIn()).toBe(4 * DOT_TASK_POLL_MS)
    for (let i = 0; i < 6; i++) await t.advance(t.dueIn())
    expect(t.dueIn()).toBe(DOT_TASK_POLL_MAX_MS)
    statuses['t1'] = 'running'
    await t.advance(t.dueIn())
    expect(t.errors.at(-1)).toBeNull()
    expect(t.dueIn()).toBe(DOT_TASK_POLL_MS)
    expect(t.tasks.jobs().map((j) => j.id)).toEqual(['t1'])
  })

  it('keeps the error while any task is failing, and says a failure again once that task had read', async () => {
    const down = new DotError('GET v1/threads/{thread}', 'HTTP 503', 503)
    const statuses: Record<string, DotTask['status'] | Error> = { t1: down, t2: 'running' }
    const t = setup(statuses)
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    const said = 'Orbit could not read a task your dot started: GET v1/threads/{thread}: HTTP 503'
    expect(t.errors).toEqual([said])
    // Another task reading fine does not clear it: t1 still fails.
    await t.mirror.append([started('m2', 2, 't2')])
    await t.tasks.scan()
    expect(t.errors).toEqual([said])
    statuses['t1'] = 'running'
    await t.advance(2 * DOT_TASK_POLL_MS)
    expect(t.errors).toEqual([said, null])
    // Failing again the same way is said again: it read in between.
    statuses['t1'] = down
    await t.advance(DOT_TASK_POLL_MS)
    expect(t.errors).toEqual([said, null, said])
  })

  it('a task ChatGPT refuses for good (404) is not read again this launch', async () => {
    const t = setup({})
    await t.mirror.append([started('m1', 1, 'gone')])
    await t.tasks.scan()
    expect(t.reads).toEqual(['gone'])
    expect(t.errors).toEqual(['Orbit could not read a task your dot started: GET v1/threads/{thread}: HTTP 404'])
    expect(t.pending()).toBe(0)
    await t.tasks.scan()
    expect(t.reads).toEqual(['gone'])
    expect(t.tasks.jobs()).toEqual([])
  })

  it('a refused sign-in, a timeout or a rate limit (401, 408, 429) is read again, not refused for good', async () => {
    for (const status of [401, 408, 429]) {
      const statuses: Record<string, DotTask['status'] | Error> = { t1: new DotError('GET v1/threads/{thread}', `HTTP ${status}`, status) }
      const t = setup(statuses)
      await t.mirror.append([started(`m-${status}`, 1, 't1')])
      await t.tasks.scan()
      expect(t.pending()).toBe(1)
      statuses['t1'] = 'running'
      await t.advance(t.dueIn())
      expect(t.tasks.jobs().map((j) => j.id)).toEqual(['t1'])
      expect(t.errors.at(-1)).toBeNull()
      t.tasks.stop()
      rmSync(join(root, 'dot'), { recursive: true, force: true })
    }
  })

  it('a task whose new status could not be recorded stays to be read, and is recorded by the next read', async () => {
    const t = setup({ t1: 'done' })
    await t.mirror.append([started('m1', 1, 't1')])
    const markTask = t.mirror.markTask.bind(t.mirror)
    let failWrites = 1
    t.mirror.markTask = async (task) => {
      if (failWrites-- > 0) throw new Error('EACCES: permission denied')
      return markTask(task)
    }
    await t.tasks.scan()
    expect(t.errors).toEqual(['Orbit could not read a task your dot started: EACCES: permission denied'])
    // Not taken as ended: read again once its wait is up.
    expect(t.pending()).toBe(1)
    await t.advance(t.dueIn())
    expect(t.reads).toEqual(['t1', 't1'])
    expect((await new DotMirror(root, ROOM).tasks()).get('t1')).toMatchObject({ status: 'done' })
    expect(t.errors.at(-1)).toBeNull()
    expect(t.pending()).toBe(0)
  })

  it("says a mirror that cannot be read, and clears it once it reads again", async () => {
    const t = setup({ t1: 'running' })
    await t.mirror.append([started('m1', 1, 't1')])
    const read = t.mirror.read.bind(t.mirror)
    let broken = true
    t.mirror.read = async () => (broken ? Promise.reject(new Error('EIO: i/o error')) : read())
    await t.tasks.scan()
    expect(t.errors).toEqual(["Orbit could not read your dot's tasks: EIO: i/o error"])
    broken = false
    await t.tasks.scan()
    expect(t.errors).toEqual(["Orbit could not read your dot's tasks: EIO: i/o error", null])
    expect(t.tasks.jobs().map((j) => j.id)).toEqual(['t1'])
  })

  it('a scan stopped while its mirror read is out reports nothing, failed or cleared', async () => {
    for (const fails of [true, false]) {
      const t = setup({ t1: 'running' })
      await t.mirror.append([started(`m-${fails}`, 1, 't1')])
      const read = t.mirror.read.bind(t.mirror)
      // A failure is showing (the mirror failed once), so a scan that works would clear it.
      t.mirror.read = () => Promise.reject(new Error('EIO'))
      await t.tasks.scan()
      expect(t.errors).toHaveLength(1)
      const held = deferred()
      let out = false
      t.mirror.read = async () => {
        out = true
        await held.promise
        if (fails) throw new Error('EIO again')
        return read()
      }
      const scan = t.tasks.scan()
      await waitUntil(() => expect(out).toBe(true))
      t.tasks.stop()
      held.resolve()
      await scan
      expect(t.errors).toHaveLength(1)
      expect(t.reads).toEqual([])
      rmSync(join(root, 'dot'), { recursive: true, force: true })
    }
  })

  it('reads nothing once stopped', async () => {
    const t = setup({ t1: 'running' })
    await t.mirror.append([started('m1', 1, 't1')])
    await t.tasks.scan()
    t.tasks.stop()
    expect(t.pending()).toBe(0)
    await t.tasks.scan()
    await t.advance(DOT_TASK_POLL_MS)
    expect(t.reads).toEqual(['t1'])
  })

  it('a read still out when it stops records nothing and reports nothing, whether it answers or fails', async () => {
    for (const answer of ['running', new Error('socket hang up')] as const) {
      const mirror = new DotMirror(root, `${ROOM}-${answer instanceof Error ? 'fail' : 'ok'}`)
      const marked: string[] = []
      const markTask = mirror.markTask.bind(mirror)
      mirror.markTask = async (task) => {
        marked.push(task.id)
        return markTask(task)
      }
      const held = deferred()
      let out = false
      const errors: (string | null)[] = []
      let changes = 0
      const tasks = new DotTasks({
        api: {
          task: async (id) => {
            out = true
            await held.promise
            if (answer instanceof Error) throw answer
            return { id, title: `Task ${id}`, status: answer, updatedAt: at(30) }
          },
        },
        mirror,
        onChange: () => changes++,
        onError: (m) => errors.push(m),
        clock: handClock(Date.UTC(2026, 10, 1, 10)).clock,
      })
      await mirror.append([started('m1', 1, 't1')])
      const scan = tasks.scan()
      await waitUntil(() => expect(out).toBe(true))
      tasks.stop()
      held.resolve()
      await scan
      // The held read finishes after the scan settled: let it run to its end before looking.
      await new Promise((r) => setImmediate(r))
      expect(marked).toEqual([])
      expect(tasks.jobs()).toEqual([])
      expect(changes).toBe(0)
      expect(errors).toEqual([])
    }
  })
})
