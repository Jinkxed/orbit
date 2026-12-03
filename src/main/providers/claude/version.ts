import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { claudeChildEnv } from './binary'

/** `claude --version` prints "2.1.319 (Claude Code)": the leading x.y.z. */
export function parseClaudeVersion(out: string): string | null {
  return /^\s*(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null
}

export interface ClaudeVersionDeps {
  /** The claude binary (the adapter's own lookup, so the version is the one its runs use). */
  bin: () => Promise<string>
  run: (bin: string) => Promise<string>
  now?: () => number
}

/**
 * A read stands this long even when the binary's file is unchanged: an install whose `claude` is a fixed wrapper (a
 * local npm install) updates without touching that file.
 */
export const VERSION_STALE_MS = 5 * 60_000

/** `claude --version`, with the environment every claude Orbit starts gets. */
export const runClaudeVersion = (bin: string, env: NodeJS.ProcessEnv = {}): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(bin, ['--version'], { encoding: 'utf8', timeout: 10_000, env: claudeChildEnv(env) }, (err, out) => (err ? reject(err) : resolve(out)))
  })

/**
 * The installed Claude Code version, or null when claude is not found or its version does not read. It is read again
 * when the file the binary resolves to changes (the installer repoints ~/.local/bin/claude at a new version) or after
 * VERSION_STALE_MS, so an update shows without restarting Orbit; otherwise a call costs a realpath and a stat. Callers
 * that ask at once (several pickers mounting) share one read, and a failed read is not kept: the next call tries again.
 */
export function claudeVersionReader(deps: ClaudeVersionDeps): () => Promise<string | null> {
  const now = deps.now ?? Date.now
  let last: { file: string; mtimeMs: number; at: number; version: Promise<string | null> } | null = null
  return async () => {
    try {
      const path = await deps.bin()
      const file = await realpath(path)
      const { mtimeMs } = await stat(file)
      if (last?.file !== file || last.mtimeMs !== mtimeMs || now() - last.at > VERSION_STALE_MS) {
        const read = { file, mtimeMs, at: now(), version: deps.run(path).then(parseClaudeVersion, () => null) }
        last = read
        // A failed read is not kept: the next call reads again.
        void read.version.then((v) => {
          if (v === null && last === read) last = null
        })
      }
      return await last.version
    } catch {
      return null
    }
  }
}
