// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { alive, killAll, waitUntil } from '../../processes'
import { CODEX_CLOUD_LIST_ARGS, codexCloudStanding } from '../../../src/main/standing/codexCloud'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-codex-cloud-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/**
 * A stand-in codex: notes the folder it ran in and its arguments, then prints `stdout` and `stderr` and exits with
 * `code`. Real Codex is never run here.
 */
function standIn(stdout: string, code = 0, stderr = ''): string {
  const bin = join(dir, 'codex')
  writeFileSync(join(dir, 'stdout'), stdout)
  writeFileSync(join(dir, 'stderr'), stderr)
  writeFileSync(
    bin,
    `#!/bin/sh\npwd -P > "${dir}/cwd"\necho "$@" > "${dir}/args"\ncat "${dir}/stdout"\ncat "${dir}/stderr" >&2\nexit ${code}\n`,
  )
  chmodSync(bin, 0o755)
  return bin
}

const TASKS = JSON.stringify({
  tasks: [{ id: 'task_e_1', url: 'https://chatgpt.com/codex/tasks/task_e_1', title: 'Fixture task', status: 'pending', updated_at: '2026-12-04T14:00:00Z' }],
  cursor: null,
})

describe('codexCloudStanding with a stand-in codex', () => {
  it('runs `cloud list --json` in a scratch folder outside any project, removes it, and lists what it printed', async () => {
    const bin = standIn(TASKS)
    const reader = codexCloudStanding({ codexBinary: async () => bin })
    await reader.refresh!()
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe(CODEX_CLOUD_LIST_ARGS.join(' '))
    const cwd = readFileSync(join(dir, 'cwd'), 'utf8').trim()
    expect(cwd).toContain('orbit-housekeeping-')
    expect(existsSync(cwd)).toBe(false)
    expect((await reader.read()).map((a) => [a.key, a.state, a.opens])).toEqual([['codex-cloud:task_e_1', 'running', true]])
  })

  it("says why when the list fails, from the CLI's stderr", async () => {
    const bin = standIn('', 1, 'Error: Not signed in. Run codex login.\n')
    const reader = codexCloudStanding({ codexBinary: async () => bin })
    await reader.refresh!()
    await expect(reader.read()).rejects.toThrow('Codex Cloud could not list tasks: Error: Not signed in. Run codex login.')
  })

  /**
   * A stand-in that notes its folder and its pid in `pidFile`, then becomes `sleep 600` (exec: the same pid, no orphaned
   * child), so it runs until it is stopped. `first` makes only the first run do so; later ones print the list.
   */
  function stuckStandIn(pidFile: string, first = false): string {
    const bin = join(dir, 'codex')
    writeFileSync(join(dir, 'stdout'), TASKS)
    const stuck = `pwd -P > "${dir}/cwd"; echo $$ > "${pidFile}"; exec sleep 600`
    writeFileSync(bin, first ? `#!/bin/sh\nif [ ! -e "${pidFile}" ]; then ${stuck}; fi\ncat "${dir}/stdout"\n` : `#!/bin/sh\n${stuck}\n`)
    chmodSync(bin, 0o755)
    return bin
  }

  /** The pid the stand-in wrote to `pidFile`, waited for; fails at once when `fetched` settles first (it exited early). */
  async function pidOf(pidFile: string, fetched: Promise<unknown>): Promise<number> {
    await waitUntil(() => expect(readFileSync(pidFile, 'utf8').trim()).toMatch(/^\d+$/), fetched)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    // Whatever the test finds, the stand-in does not outlive it.
    onTestFinished(() => killAll([pid]))
    return pid
  }

  it('stops a fetch still running when it is disposed, settling only once the process is gone and its folder removed', async () => {
    const pidFile = join(dir, 'pid')
    const reader = codexCloudStanding({ codexBinary: async () => stuckStandIn(pidFile) })
    onTestFinished(() => reader.dispose!())
    const fetched = reader.refresh!()
    const pid = await pidOf(pidFile, fetched)
    const cwd = readFileSync(join(dir, 'cwd'), 'utf8').trim()
    expect(alive(pid)).toBe(true)
    expect(existsSync(cwd)).toBe(true)
    await reader.dispose!()
    // Checked the moment dispose settles: nothing is left for the quit to leave behind.
    expect(alive(pid)).toBe(false)
    expect(existsSync(cwd)).toBe(false)
    await fetched
    expect(await reader.read()).toEqual([])
  })

  it('a forced refresh stops a fetch still running and starts another, whose list read() answers', async () => {
    const pidFile = join(dir, 'stuck')
    const reader = codexCloudStanding({ codexBinary: async () => stuckStandIn(pidFile, true) })
    onTestFinished(() => reader.dispose!())
    const stuck = reader.refresh!()
    const pid = await pidOf(pidFile, stuck)
    // Not forced, a refresh joins the fetch under way.
    expect(reader.refresh!()).toBe(stuck)
    const fresh = reader.refresh!(true)
    expect(fresh).not.toBe(stuck)
    // The stopped fetch settles once its process has exited.
    await stuck
    expect(alive(pid)).toBe(false)
    await fresh
    expect((await reader.read()).map((a) => a.key)).toEqual(['codex-cloud:task_e_1'])
  })
})
