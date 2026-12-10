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
  'tests/main/outside/liveness.test.ts',
  'tests/main/outside/watcher.process.test.ts',
  'tests/main/outside/worktreeCleanup.test.ts',
  'tests/main/providers/claude.keeper.test.ts',
  'tests/main/providers/codex.reattach.test.ts',
  'tests/main/providers/codex.server.test.ts',
  'tests/main/providers/codex.socket.test.ts',
  'tests/main/providers/common.test.ts',
  'tests/main/providers/fakeCodex.test.ts',
  'tests/main/sessionTools/relay.process.test.ts',
  'tests/main/shell.test.ts',
  'tests/main/shifts/**/*.process.test.ts',
  'tests/main/sites/**/*.process.test.ts',
  'tests/main/standing/codexCloud.process.test.ts',
  'tests/main/terminal/**/*.process.test.ts',
  'tests/main/unixSocket.test.ts',
  'tests/scripts/**/*.test.ts',
]
const EXCLUDE = ['tests/live/**', 'node_modules/**']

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
    // A quarter of the cores: each real-process test's worker starts children that need CPU of their own. Measured
    // 2026-12-03 on 14 cores: one worker per core failed 40 of these on time limits, half the cores 40, four workers 4
    // (the keeper races since fixed), and four took no longer in all (198 s against 195 s).
    maxWorkers: '25%',
    projects: [
      { extends: true, test: { name: 'unit', include: ['tests/**/*.test.{ts,tsx}'], exclude: [...EXCLUDE, ...REAL_PROCESSES] } },
      {
        extends: true,
        test: {
          name: 'processes',
          include: REAL_PROCESSES,
          sequence: { groupOrder: 1 },
          // Each of these starts real programs, and on a Mac with an endpoint-security agent every start of one that is
          // not Apple's waits in the agent's queue, shared with every other process on the machine. Measured 2026-12-04
          // during this stage, then run on the `node` in PATH: p50 1 s, p90 12 s, worst 17.6 s, against 5 to 34 ms with the
          // machine quiet. Vitest's 5 s and 10 s defaults timed the queue, not Orbit. The stage now runs on the Electron
          // binary (package.json `test`), which starts about twice as fast and still waits in that queue.
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
})
