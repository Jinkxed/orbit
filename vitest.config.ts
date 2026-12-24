import type { ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

/**
 * Test files that start real processes (git, a fake CLI, a keeper, lsof, a shell). They run as their own stage after
 * the rest, so the jsdom files' CPU never slows their children's start: under one worker per core a child process took
 * a second or more to start and these timed out with nothing wrong.
 */
const REAL_PROCESSES = [
  'tests/fixtures/nodeLauncher.test.ts',
  'tests/main/approvals/server.test.ts',
  'tests/main/dataRootMove.test.ts',
  'tests/main/detached.test.ts',
  'tests/main/files.test.ts',
  'tests/main/git/**/*.test.ts',
  'tests/main/hooks/claudeSettings.test.ts',
  'tests/main/housekeeping/**/*.test.ts',
  'tests/main/ipc.test.ts',
  'tests/main/keeper/**/*.test.ts',
  'tests/main/openrouter/**/*.process.test.ts',
  'tests/main/outside/watcher.process.test.ts',
  'tests/main/outside/worktreeCleanup.test.ts',
  'tests/main/providers/claude.keeper.test.ts',
  'tests/main/providers/codex.reattach.test.ts',
  'tests/main/providers/codex.socket.test.ts',
  'tests/main/providers/common.test.ts',
  'tests/main/providers/fakeCodex.test.ts',
  'tests/main/sessionTools/relay.process.test.ts',
  'tests/main/sessionTools/tools.test.ts',
  'tests/main/shell.test.ts',
  'tests/main/shifts/**/*.process.test.ts',
  'tests/main/sites/**/*.process.test.ts',
  'tests/main/standing/codexCloud.process.test.ts',
  'tests/main/terminal/**/*.process.test.ts',
  'tests/main/unixSocket.test.ts',
  'tests/main/usage/fetch.test.ts',
  'tests/scripts/**/*.test.ts',
]
// This suite compiles and launches a native stand-in, then replaces it repeatedly. Keep the first
// macOS scan of each new executable out of the queue of concurrent git and keeper process starts.
const NATIVE_SERVER = ['tests/main/providers/codex.server.test.ts']
// Measures registry unlink notifications with a real child process. Keep the process limits and isolate file writes.
const REGISTRY_WATCH = ['tests/main/outside/liveness.test.ts']
// These exercise real macOS folder notifications, including the delay from a write to its scan.
// Run before the other suites. Even after their workers exit, queued filesystem activity can
// delay native folder notifications until after the assertion deadline.
const FOLDER_WATCHES = [
  'tests/main/outside/watcher.test.ts',
  'tests/main/outside/appTitles.test.ts',
  'tests/main/outside/jobsLive.test.ts',
  'tests/main/themes.test.ts',
  'tests/main/watchFiles.test.ts',
]
const EXCLUDE = ['tests/live/**', 'tests/bench/**', 'node_modules/**']

// On a Mac with an endpoint-security agent every start of one that is
// not Apple's waits in the agent's queue, shared with every other process on the machine. Measured 2026-12-04
// during this stage, then run on the `node` in PATH: p50 1 s, p90 12 s, worst 17.6 s, against 5 to 34 ms with the
// machine quiet. Vitest's 5 s and 10 s defaults timed the queue, not Orbit. The stage now runs on the Electron
// binary (package.json `test`), which starts about twice as fast and still waits in that queue.
const PROCESS_TIMEOUTS = { testTimeout: 30_000, hookTimeout: 30_000 }

const workerPreload = `--require=${resolve(__dirname, 'tests/fixtures/vitestWorkerLifetime.cjs')}`

// The pool can report only "Channel closed" after a fork dies. Observe the exit in the runner,
// even for SIGKILL, before the pool's own exit handler. Normal recycling sends SIGTERM.
function observeFork(event: unknown): void {
  const child = (event as { process: ChildProcess }).process
  child.once('exit', (code, signal) => {
    if (!child.spawnargs.includes(workerPreload) || (child.killed && signal === 'SIGTERM')) return
    process.stderr.write(`[vitest] worker ${child.pid} exited with ${signal ? `signal ${signal}` : `code ${code}`}\n`)
  })
}

export default defineConfig({
  plugins: [react()],
  // Orbit's copy of the parts of the Section design system it uses; electron.vite.config.ts matches.
  resolve: { alias: [{ find: /^@orbit\/design-system/, replacement: resolve(__dirname, 'src/design-system') }] },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./tests/setup.ts'],
    // Vitest blanks CSS by default; the color-theme tests read these two raw, as the app does.
    css: { include: [/tokens\.css/, /renderer\/theme\.css/] },
    // Each project names its own files: a project that extends the root adds to its include rather than replacing it.
    exclude: EXCLUDE,
    pool: 'forks',
    execArgv: [workerPreload],
    reporters: ['default', {
      onInit(vitest) {
        const children = channel('child_process')
        children.subscribe(observeFork)
        vitest.onClose(() => { children.unsubscribe(observeFork) })
      },
    }],
    // A quarter of the cores: each real-process test's worker starts children that need CPU of their own. Measured
    // 2026-12-03 on 14 cores: one worker per core failed 40 of these on time limits, half the cores 40, four workers 4
    // (the keeper races since fixed), and four took no longer in all (198 s against 195 s).
    maxWorkers: '25%',
    projects: [
      {
        extends: true,
        test: {
          // Vitest schedules a single worker in group zero last when --isolate is set.
          name: 'folder-watches', include: FOLDER_WATCHES, sequence: { groupOrder: 1 },
          maxWorkers: 1, isolate: false, env: { ORBIT_SHARED_TEST_FORK: '1' },
        },
      },
      { extends: true, test: { name: 'unit', include: ['tests/**/*.test.{ts,tsx}'], sequence: { groupOrder: 2 }, exclude: [...EXCLUDE, ...REAL_PROCESSES, ...NATIVE_SERVER, ...REGISTRY_WATCH, ...FOLDER_WATCHES] } },
      { extends: true, test: { name: 'processes', include: REAL_PROCESSES, sequence: { groupOrder: 3 }, ...PROCESS_TIMEOUTS } },
      { extends: true, test: { name: 'native-server', include: NATIVE_SERVER, sequence: { groupOrder: 4 }, ...PROCESS_TIMEOUTS } },
      { extends: true, test: { name: 'registry-watch', include: REGISTRY_WATCH, sequence: { groupOrder: 5 }, ...PROCESS_TIMEOUTS } },
    ],
  },
})
