/** Launch decisions app.ts makes before anything opens, kept apart from Electron so tests can reach them. */
import { isRecord } from '../shared/guards'

/** How long a dev launch keeps asking for the lock: electron-vite starts the new process as it stops the old one. */
export const LOCK_RETRY_MS = 5000
/** How often it asks again meanwhile. */
const LOCK_RETRY_INTERVAL_MS = 250

/** The data a retried lock request carries, so the running Orbit ignores it (the first request already reached it). */
export const LOCK_RETRY_DATA = { orbitLockRetry: true }

/** Whether a `second-instance` event is a retried lock request (LOCK_RETRY_DATA), not a new launch handing over. */
export const isLockRetry = (data: unknown): boolean => isRecord(data) && data['orbitLockRetry'] === true

export interface InstanceLockOpts {
  /** app.requestSingleInstanceLock; `retry` marks a request after the first. */
  request(retry: boolean): boolean
  /** How long to keep asking after the first refusal; 0 asks once (the packaged app hands over at once). */
  retryMs: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log(message: string): void
}

/**
 * Whether this launch holds the lock on the real data root; false means another Orbit keeps it, and this launch hands
 * over its link (or just the focus) and quits before it opens anything. Every launch on the real root asks, dev and
 * packaged alike: both keep Electron's userData in the same folder (~/Library/Application Support/orbit and .../Orbit
 * are one folder on the case-insensitive disk), so one lock keeps them apart; a second one would settle the first one's
 * live turns as interrupted and expire its approvals. A dev launch asks again for up to `retryMs`, since electron-vite's
 * hot restart starts it while the old process is still quitting; when the old one stays (its quit held for running
 * turns), the launch says why it quits. Launches on a temp root (ORBIT_HOME, smoke) take no lock, so tests and worktree
 * checks run side by side.
 */
export async function instanceLock(onRealRoot: boolean, opts: InstanceLockOpts): Promise<boolean> {
  if (!onRealRoot || opts.request(false)) return true
  const { intervalMs = LOCK_RETRY_INTERVAL_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = opts
  const deadline = now() + opts.retryMs
  while (now() < deadline) {
    await sleep(intervalMs)
    if (opts.request(true)) return true
  }
  opts.log('[orbit] another Orbit is running on this data root; it keeps the lock, so this launch quits')
  return false
}

/**
 * The launch, in the order that keeps links and the Dock working and keeps everything that reads the terminal's
 * environment after it: nothing until the lock is this launch's; then `open` (the store, IPC, the window and the Dock
 * handler) and `linksReady` (links held since launch open) run at once, one after the other, before anything is awaited,
 * so a link that launched Orbit finds IPC and the window, never opens a second one. Then the launch waits for the
 * terminal's environment (`env`: adopted, failed or timed out; at once in a launch that adopts none) and runs the start
 * `open` returned: everything that reads config from process.env (the approval hooks, the check of last time's runs, the
 * watchers, every CLI lookup and start). `open` gets `ready`, which settles with that start: every IPC handler waits for
 * it (registerIpc's early channels aside), so a call made while the environment is still being read waits for it too.
 * `open` returns the start and `linksReady` undefined, so an async one (an await slipped in) does not type-check.
 */
export interface LaunchSteps {
  lock: Promise<boolean>
  open(ready: Promise<void>): () => Promise<void>
  linksReady(): undefined
  env: Promise<void>
}

export async function launchInOrder(steps: LaunchSteps): Promise<void> {
  if (!(await steps.lock)) return
  let settle!: (started: Promise<void>) => void
  const ready = new Promise<void>((resolve) => (settle = resolve))
  const start = steps.open(ready)
  steps.linksReady()
  await steps.env
  const started = start()
  settle(started)
  await started
}

/** The page a window loads: the dev server's URL only in a dev launch; a packaged app always loads its bundled page. */
export function rendererDevUrl(isPackaged: boolean, env: NodeJS.ProcessEnv): string | null {
  return isPackaged ? null : env['ELECTRON_RENDERER_URL'] || null
}
