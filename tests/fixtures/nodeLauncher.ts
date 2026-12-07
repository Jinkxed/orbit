import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `text` as an executable named `name`, written once to a path named by its content and reused by every later run.
 * macOS scans a newly written executable on its first run, one at a time for the whole machine, so a fresh copy per
 * test file could wait seconds behind every other new executable before it started. Written under a unique name and
 * renamed into place, so workers writing it at once never run a half-written file.
 */
export function executable(name: string, text: string): string {
  const bin = join(tmpdir(), 'orbit-test-bin', createHash('sha256').update(text).digest('hex').slice(0, 16), name)
  if (!existsSync(bin)) placeAtomically(bin, (partial) => writeFileSync(partial, text, { mode: 0o755 }))
  return bin
}

/** Makes `path` with `make` under a unique name beside it, then renames it into place. */
function placeAtomically(path: string, make: (partial: string) => void): void {
  mkdirSync(dirname(path), { recursive: true })
  const partial = `${path}.${randomUUID()}`
  make(partial)
  renameSync(partial, path)
}

let interpreterPath: string | undefined

/**
 * The node running the tests, by a path a `#!` line can hold: the suite runs on `Electron Helper.app` (package.json),
 * whose path has spaces, and a `#!` line ends its interpreter at the first one. A symlink to it in this checkout's
 * node_modules, so a stand-in's command line still names the checkout (`worktree.mjs clean` finds the strays of a removed
 * worktree by that) and the link goes with the worktree.
 */
export function interpreter(): string {
  if (interpreterPath) return interpreterPath
  const link = join(__dirname, '..', '..', 'node_modules', '.orbit-test-node')
  if (readlinkOrNull(link) !== process.execPath) placeAtomically(link, (partial) => symlinkSync(process.execPath, partial))
  return (interpreterPath = link)
}

const readlinkOrNull = (path: string): string | null => {
  try {
    return readlinkSync(path)
  } catch {
    return null
  }
}

/** `s` quoted for the shell. */
const sh = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * A fake CLI script (`script`, an .mjs) as an executable named `name` that starts the node running the tests by its
 * absolute path. A fixture's own `#!/usr/bin/env node` looks node up on the user's PATH (an nvm shim, say): a dependency
 * on the machine's shell, and two execs per start (env, then node), which on a loaded machine took half a second or
 * more each.
 */
export function nodeLauncher(script: string, name = basename(script)): string {
  return executable(name, `#!${interpreter()}\nimport(${JSON.stringify(pathToFileURL(script).href)})\n`)
}

/** The fake claude a keeper runs (keeper/fake-claude.mjs), launched as `claude`. */
export const fakeClaudeBin = (): string => nodeLauncher(join(__dirname, 'keeper/fake-claude.mjs'), 'claude')

/**
 * The fake codex CLI (codex/fake-codex.mjs). Its `--version`, which Orbit runs before every server start, is answered
 * by the shell as the fixture answers it (FAKE_CODEX_VERSION, else 0.0.0, once FAKE_CODEX_VERSION_HOLD's file exists),
 * so the check costs a shell's start, not a node's. Anything else execs node on the fixture, so the server's command
 * line keeps the arguments Orbit recognizes it by.
 */
export const fakeCodexBin = (): string =>
  executable(
    'fake-codex.mjs',
    [
      '#!/bin/sh',
      'if [ "$1" = --version ]; then',
      // FAKE_CODEX_VERSION_HOLD names a file to wait for first, as a codex whose start is held up.
      '  while [ -n "$FAKE_CODEX_VERSION_HOLD" ] && [ ! -e "$FAKE_CODEX_VERSION_HOLD" ]; do sleep 0.1; done',
      // FAKE_CODEX_VERSION_LOG gets a line per run, so a test can count them.
      '  [ -n "$FAKE_CODEX_VERSION_LOG" ] && echo ran >> "$FAKE_CODEX_VERSION_LOG"',
      '  echo "codex-cli ${FAKE_CODEX_VERSION-0.0.0}"; exit 0',
      'fi',
      `exec ${sh(process.execPath)} ${sh(join(__dirname, 'codex/fake-codex.mjs'))} "$@"`,
      '',
    ].join('\n'),
  )
