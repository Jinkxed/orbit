/**
 * What a keeper trusts before it acts (Chad's ruling of 2026-12-03, 3a): the process that started it, and the pipe it
 * reads its orders from. A keeper runs code as Orbit, whose macOS privacy grants its child inherits, so it must not do
 * the bidding of anything but Orbit: another process of this user that starts one is refused, and a keeper's config
 * comes only over its stdin, a pipe only Orbit and the keeper hold, never from a file another process could write.
 * Electron-free: the keeper process imports this.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pidAlive } from '../outside/liveness'
import { LSOF_TIMEOUT_MS, processExecutable } from '../detached'
import { currentUid } from '../fsAtomic'
import type { Readable } from 'node:stream'
import type { KeeperLauncher } from './mode'

/** A keeper's parent, as launcherRefusal reads it; tests inject their own. */
export interface ParentProcess {
  pid: number
  /** The executable a pid runs (detached.ts processExecutable), or null when it does not run. */
  executableOf(pid: number): Promise<string | null>
}

const ownParent = (): ParentProcess => ({ pid: process.ppid, executableOf: processExecutable })

/**
 * Why a keeper must not run, or null when the process that started it is Orbit: alive (a keeper whose parent is gone
 * was handed to launchd, pid 1, so nothing says who started it) and running the executable `launcher` names
 * (mode.ts keeperLauncher). Compared as real paths, so a symlinked folder on either side is not a mismatch. A read of
 * the parent's executable that gives nothing (lsof timed out under load) is tried once more while the parent lives.
 */
export async function launcherRefusal(launcher: KeeperLauncher, parent: ParentProcess = ownParent()): Promise<string | null> {
  if ('refused' in launcher) return launcher.refused
  const gone = () => parent.pid <= 1 || !pidAlive(parent.pid)
  if (gone()) return `its parent (pid ${parent.pid}) is not running, so nothing shows Orbit started it`
  const running = (await parent.executableOf(parent.pid)) ?? (gone() ? null : await parent.executableOf(parent.pid))
  if (!running) return `could not read what its parent (pid ${parent.pid}) runs`
  if (realOrSelf(running) !== realOrSelf(launcher.parent)) return `its parent (pid ${parent.pid}) runs ${running}, not Orbit (${launcher.parent})`
  return null
}

/** `path` with every symlink in it resolved, or as it is (absolute) when it cannot be (it is gone). */
export const realOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Reads a file a keeper only reads for what it shows, never for what it runs (the Codex watcher's titles), only when
 * nothing but this user could have put it there: a regular file of this user's with mode 0600, opened without
 * following a symlink. Throws with the reason otherwise.
 */
export function readTrustedFile(path: string): string {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path} goes through a symlink`)
    throw err
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error(`${path} is not a regular file`)
    if (st.uid !== currentUid()) throw new Error(`${path} is not this user's`)
    if ((st.mode & 0o777) !== 0o600) throw new Error(`${path} has mode ${(st.mode & 0o777).toString(8)}, not 600`)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

/** The most a keeper's config may be, and how long it may take to arrive once the keeper reads it. */
export const CONFIG_MAX_BYTES = 64 * 1024
export const CONFIG_TIMEOUT_MS = 5000

/**
 * What a quit allows a keeper's process to start before its own code runs (Electron's boot; Node compiling it from
 * source), including the hold an endpoint-security agent may put on the exec: on Chad's Mac a bare `node -e ''` took
 * 23 s at a busy moment (measured 2026-12-04). With this a quit's answer time is 30 s.
 */
const KEEPER_BOOT_MS = 17_000
/**
 * What a quit gives a keeper started just before it to answer, so it passes its launcher check while Orbit still runs:
 * its boot, its launcher check (two lsof reads at most) and its config read, each at its bound. Only a quit's own
 * deadline holds it (QUIT_MS, QUIT_LET_GO_MS): any other start waits on the keeper while it runs, however long its exec
 * is held (client.ts spawnConfirmed), and a Stop ends a Claude start still waiting.
 */
export const KEEPER_ANSWER_MS = KEEPER_BOOT_MS + 2 * LSOF_TIMEOUT_MS + CONFIG_TIMEOUT_MS

/** `config` as a keeper's stdin: its JSON, or a throw naming the limit when a keeper would refuse it for its size. */
export function keeperInput(config: object): string {
  const text = JSON.stringify(config)
  const bytes = Buffer.byteLength(text)
  if (bytes > CONFIG_MAX_BYTES) throw new Error(`the keeper's config is ${bytes} bytes, over the ${CONFIG_MAX_BYTES} a keeper reads`)
  return text
}

/**
 * A keeper's config: everything on `input` (its stdin, which Orbit writes once and closes) up to its end, as text.
 * Rejects when it is empty, larger than `maxBytes`, or has not ended within `timeoutMs`, so a keeper never waits on, or
 * holds, an input it was not meant to get.
 */
export function readPipedConfig(input: Readable, opts: { maxBytes?: number; timeoutMs?: number } = {}): Promise<string> {
  const { maxBytes = CONFIG_MAX_BYTES, timeoutMs = CONFIG_TIMEOUT_MS } = opts
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const done = (err: Error | null) => {
      clearTimeout(timer)
      input.off('data', onData).off('end', onEnd).off('error', done)
      if (err) {
        input.destroy()
        return reject(err)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.length === 0) reject(new Error('no config came on stdin'))
      else resolve(text)
    }
    const onData = (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += b.length
      if (size > maxBytes) return done(new Error(`the config on stdin is over ${maxBytes} bytes`))
      chunks.push(b)
    }
    const onEnd = () => done(null)
    const timer = setTimeout(() => done(new Error(`the config on stdin did not end within ${timeoutMs}ms`)), timeoutMs)
    input.on('data', onData).once('end', onEnd).once('error', done)
  })
}
