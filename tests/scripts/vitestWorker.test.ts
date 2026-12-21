import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { alive, killAll, waitUntil } from '../processes'

async function exerciseWorker(mode: 'signal' | 'hold' | 'disconnect' | 'pass' | 'fail', interrupt?: NodeJS.Signals) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-vitest-worker-'))
  const marker = join(dir, 'worker')
  const runner = spawn(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run',
    '--config', 'tests/fixtures/vitestWorker/vitest.config.ts',
    '--maxWorkers=1', '--minWorkers=1',
  ], {
    env: { ...process.env, ORBIT_VITEST_WORKER_MARKER: marker, ORBIT_VITEST_WORKER_MODE: mode },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  // The outer worker can exit on IPC loss before this test gets to its finally block.
  const stopRunner = () => runner.kill('SIGKILL')
  // Direct signals skip the exit event. Forward them to ourselves after the one-shot handler is gone.
  const stopOnSignal = (signal: NodeJS.Signals) => {
    stopRunner()
    process.kill(process.pid, signal)
  }
  const forgetRunner = () => {
    process.off('exit', stopRunner)
    process.off('SIGTERM', stopOnSignal)
    process.off('SIGINT', stopOnSignal)
  }
  process.once('exit', stopRunner)
  process.once('SIGTERM', stopOnSignal)
  process.once('SIGINT', stopOnSignal)
  runner.once('exit', forgetRunner)
  runner.once('error', forgetRunner)

  let stderr = ''
  runner.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data })
  let result: { status: number | null; signal: NodeJS.Signals | null } | undefined
  const closed = new Promise<string>((resolve, reject) => {
    runner.once('error', reject)
    runner.once('close', (status, signal) => {
      result = { status, signal }
      resolve(`${signal ?? `exit ${status}`}: ${stderr}`)
    })
  })
  const readMarker = () => readFileSync(marker, 'utf8').trim().split('\n')
  let workerPid: number | undefined
  try {
    await waitUntil(() => {
      const pid = Number(readMarker()[0])
      expect(pid).toBeGreaterThan(0)
      workerPid = pid
    }, closed)
    if (interrupt) expect(runner.kill(interrupt)).toBe(true)
    // Use the test's deadline so an interrupted or hanging nested run still gets cleaned up.
    await waitUntil(() => expect(result).toBeDefined(), closed)
    await waitUntil(() => expect(alive(workerPid!)).toBe(false))
    const [, ...events] = readMarker()
    return { ...result!, stderr, events }
  } finally {
    if (runner.pid && runner.exitCode === null && runner.signalCode === null) {
      stopRunner()
      await closed
    }
    if (workerPid) await killAll([workerPid])
    rmSync(dir, { recursive: true, force: true })
  }
}

it.each([
  ['SIGINT', { status: 130, signal: null }],
  ['SIGTERM', { status: 143, signal: null }],
  ['SIGKILL', { status: null, signal: 'SIGKILL' }],
] as const)('stops the worker when only its runner receives %s', async (signal, result) => {
  expect(await exerciseWorker('hold', signal)).toMatchObject({ ...result, events: [] })
})

it('stops the worker when the IPC channel closes while the runner is still alive', async () => {
  const result = await exerciseWorker('disconnect')
  expect(result.stderr).toMatch(/worker \d+ exited with code 1/)
  expect(result).toMatchObject({ status: 1, signal: null, events: ['disconnect requested'] })
})

it('preserves the result of a completed test run', async () => {
  const result = await exerciseWorker('pass')
  expect(result.stderr).not.toMatch(/worker \d+ exited/)
  expect(result).toMatchObject({ status: 0, signal: null, events: [] })
})

it('preserves assertion failures from a completed test run', async () => {
  const result = await exerciseWorker('fail')
  expect(result).toMatchObject({ status: 1, signal: null, events: [] })
  expect(result.stderr).toContain("expected 'fail' to be 'pass'")
})

it('reports the signal when a worker dies before it can report an error', async () => {
  const result = await exerciseWorker('signal')
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/worker \d+ exited with signal SIGKILL/)
})

it('spares process groups and pids now belonging to a worker or its runner during cleanup', async () => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  try {
    await killAll([Number(''), -42, process.pid, process.ppid], 0)
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
  } finally {
    kill.mockRestore()
  }
})
