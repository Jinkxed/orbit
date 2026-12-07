// @vitest-environment node
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { waitUntil } from '../../processes'
import { CODEX_CLOUD_LIST_ARGS, codexCloudStanding, taskLink } from '../../../src/main/standing/codexCloud'
import { RunError, type Runner } from '../../../src/main/usage/fetch'

const FETCHED_AT = '2026-12-04T15:00:00.000Z'
const now = () => new Date(FETCHED_AT)
const bin = async () => '/fixture/codex'

/** A task as `codex cloud list --json` prints it (the fields the CLI writes, ids made up). */
const task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  url: `https://chatgpt.com/codex/tasks/${id}`,
  title: `Task ${id}`,
  status,
  updated_at: '2026-12-04T14:00:00Z',
  environment_id: 'env_fixture',
  environment_label: 'fixture/repo',
  summary: { files_changed: 1, lines_added: 2, lines_removed: 0 },
  is_review: false,
  attempt_total: 1,
  ...extra,
})

/** What a run answers: its stdout, or the error it rejects with. */
type Answer = string | Error

/**
 * A run that answers with `out` and records each call (binary, args, folder, whether the folder existed then, and its
 * timeout).
 */
function answering(out: Answer | (() => Answer)) {
  const calls: { bin: string; args: string[]; cwd: string; cwdExisted: boolean; timeoutMs: number | undefined }[] = []
  const run: Runner = async (b, args, { cwd, timeoutMs }) => {
    calls.push({ bin: b, args, cwd, cwdExisted: existsSync(cwd), timeoutMs })
    const answer = typeof out === 'function' ? out() : out
    if (answer instanceof Error) throw answer
    return answer
  }
  return { run, calls }
}

const ok = (tasks: unknown[]): string => JSON.stringify({ tasks, cursor: null })
/** A list that exited non-zero, as runCli rejects it. */
const exited = (stderr: string[], message = '/fixture/codex exited with 1'): RunError => new RunError(message, 'EXIT', '', stderr.join('\n'))

describe('codexCloudStanding', () => {
  it('has no agents before any fetch, and never runs the CLI on read', async () => {
    const { run, calls } = answering(ok([task('t1', 'ready')]))
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    expect(await reader.read()).toEqual([])
    expect(await reader.link('t1')).toBeNull()
    expect(calls).toEqual([])
  })

  it('lists each task of the last fetch as of its time, from a scratch folder removed after', async () => {
    const { run, calls } = answering(ok([task('task_e_1', 'pending'), task('task_e_2', 'ready'), task('task_e_3', 'applied'), task('task_e_4', 'error')]))
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect(calls).toHaveLength(1)
    // No clock: the list waits on the process, stopped only by the quit.
    expect(calls[0]).toMatchObject({ bin: '/fixture/codex', args: CODEX_CLOUD_LIST_ARGS, cwdExisted: true, timeoutMs: undefined })
    expect(existsSync(calls[0]!.cwd)).toBe(false)
    const agents = await reader.read()
    expect(agents[1]).toEqual({
      key: 'codex-cloud:task_e_2',
      provider: 'codex',
      source: 'codex-cloud',
      name: 'Task task_e_2',
      schedule: null,
      enabled: null,
      state: 'done',
      lastRun: { id: 'task_e_2', at: '2026-12-04T14:00:00.000Z', result: 'ok', opens: true },
      nextRunAt: null,
      runs: [{ id: 'task_e_2', at: '2026-12-04T14:00:00.000Z', result: 'ok', opens: true }],
      opens: true,
      freshness: { kind: 'as-of', at: FETCHED_AT },
    })
    expect(agents.map((a) => [a.state, a.lastRun!.result])).toEqual([
      ['running', 'running'],
      ['done', 'ok'],
      ['done', 'ok'],
      ['failed', 'failed'],
    ])
    expect(await reader.link('task_e_3')).toBe('https://chatgpt.com/codex/tasks/task_e_3')
    expect(await reader.link('nope')).toBeNull()
  })

  it('reads a status it does not know as done unless it is clearly active or failing', async () => {
    const { run } = answering(ok([task('a', 'in_progress'), task('b', 'queued'), task('c', 'cancelled_by_user'), task('d', 'FAILED'), task('e', 'brand_new_word')]))
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect((await reader.read()).map((a) => a.state)).toEqual(['running', 'running', 'done', 'failed', 'done'])
  })

  it('gives an untitled task a name, and keeps a later fetch over an earlier one', async () => {
    let tasks: unknown[] = [task('t1', 'pending', { title: '  ' })]
    const { run } = answering(() => ok(tasks))
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect((await reader.read()).map((a) => [a.name, a.state])).toEqual([['Untitled task', 'running']])
    tasks = [task('t1', 'ready', { title: 'Fix the parser' })]
    await reader.refresh!()
    expect((await reader.read()).map((a) => [a.name, a.state])).toEqual([['Fix the parser', 'done']])
  })

  it('refuses a link that is not https on chatgpt.com, and the task then does not open', async () => {
    const { run } = answering(
      ok([
        task('http', 'ready', { url: 'http://chatgpt.com/codex/tasks/http' }),
        task('other', 'ready', { url: 'https://chatgpt.com.evil.example/codex/tasks/other' }),
        task('js', 'ready', { url: 'javascript:alert(1)' }),
        task('none', 'ready', { url: null }),
      ]),
    )
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    const agents = await reader.read()
    expect(agents.map((a) => [a.opens, a.lastRun!.opens])).toEqual([
      [false, false],
      [false, false],
      [false, false],
      [false, false],
    ])
    for (const a of agents) expect(await reader.link(a.lastRun!.id)).toBeNull()
    expect(taskLink('https://chatgpt.com/codex/tasks/x')).toBe('https://chatgpt.com/codex/tasks/x')
    expect(taskLink('not a url')).toBeNull()
  })

  it("throws, after a failed fetch, the CLI's first stderr line as one safe line, cut short, and keeps no older tasks", async () => {
    let out: Answer = ok([task('t1', 'ready')])
    const { run } = answering(() => out)
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect(await reader.read()).toHaveLength(1)
    out = exited(['', 'Error: not signed in; run codex login', 'second line'])
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow(/^Codex Cloud could not list tasks: Error: not signed in; run codex login$/)
    expect(await reader.link('t1')).toBeNull()
    out = exited(['x'.repeat(500)])
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow(`Codex Cloud could not list tasks: ${'x'.repeat(200)}\u2026`)
    out = exited(['Error:\u0007 <b>bold</b>'])
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud could not list tasks: Error: \u2039b\u203abold\u2039/b\u203a')
    out = exited([], '/fixture/codex exited with a signal')
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud could not list tasks: /fixture/codex exited with a signal')
  })

  it('throws a sentence when the list is not the shape it reads', async () => {
    let stdout = 'Welcome to Codex'
    const { run } = answering(() => stdout)
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud answered with something other than JSON.')
    stdout = JSON.stringify({ items: [] })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow("Codex Cloud's task list has no tasks array.")
    stdout = JSON.stringify({ tasks: [{ id: 't1' }] })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('A Codex Cloud task has no id or status.')
    stdout = JSON.stringify({ tasks: [{ ...task('t1', 'ready'), updated_at: 'yesterday' }] })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud task t1 has no time it was updated.')
  })

  it('has no agents and no problem when the CLI retired `codex cloud`, and lists again once a Codex has it', async () => {
    let out: Answer = exited(["error: unrecognized subcommand 'cloud'", '', 'Usage: codex [OPTIONS] [PROMPT]'], '/fixture/codex exited with 2')
    const { run, calls } = answering(() => out)
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect(await reader.read()).toEqual([])
    expect(calls).toHaveLength(1)
    // Any other refusal is still a failure the tab shows.
    out = exited(["error: unrecognized subcommand 'list'"])
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow("Codex Cloud could not list tasks: error: unrecognized subcommand 'list'")
    out = ok([task('t1', 'ready')])
    await reader.refresh!()
    expect(await reader.read()).toHaveLength(1)
  })

  it('has no agents and no problem when Codex is not installed, and runs nothing', async () => {
    const { run, calls } = answering(ok([task('t1', 'ready')]))
    const reader = codexCloudStanding({ codexBinary: async () => null, run, now })
    await reader.refresh!()
    expect(await reader.read()).toEqual([])
    expect(calls).toEqual([])
  })

  it('has no agents and no problem when the binary is gone by the time it runs', async () => {
    const run: Runner = async () => {
      throw new RunError('/fixture/codex not found', 'ENOENT')
    }
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    expect(await reader.read()).toEqual([])
  })

  it('throws when the CLI could not start for another reason', async () => {
    const run: Runner = async () => {
      throw Object.assign(new Error('spawn /fixture/codex EACCES'), { code: 'EACCES' })
    }
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud could not list tasks: spawn /fixture/codex EACCES')
  })

  it('joins a refresh that is already running instead of starting a second list', async () => {
    let finish!: (stdout: string) => void
    let started = 0
    const run: Runner = () => {
      started++
      return new Promise((resolve) => (finish = resolve))
    }
    const reader = codexCloudStanding({ codexBinary: bin, run, now })
    const first = reader.refresh!()
    const second = reader.refresh!()
    expect(second).toBe(first)
    await waitUntil(() => expect(started).toBe(1))
    finish(ok([task('t1', 'ready')]))
    await Promise.all([first, second])
    expect(started).toBe(1)
    expect(await reader.read()).toHaveLength(1)
  })
})
