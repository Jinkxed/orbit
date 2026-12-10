import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { NOT_AN_OPENROUTER_KEY, OPENROUTER_KEY_PATTERN } from '../../shared/openrouter'
import { defaultOrbitHome } from '../paths'

/*
 * Orbit's OpenRouter key in the macOS Keychain, through Apple's `security` tool (TOOL-410). The key is written on
 * `security -i`'s stdin, never in an argument, so it never shows in a process list; it is checked against
 * OPENROUTER_KEY_PATTERN first, so it cannot break out of the quoted command line. An item `security` made reads back
 * silently through `security` (Codex's auth command reads it per request, route.ts).
 */

/** Apple's `security`: the one Orbit uses, and the one Codex's auth command runs. */
export const SECURITY_BIN = '/usr/bin/security'
/** The Keychain item's service for the default data root, and its account. */
export const KEYCHAIN_SERVICE = 'Orbit OpenRouter'
export const KEYCHAIN_ACCOUNT = 'openrouter'

/**
 * The Keychain item's service for a data root: the default root's is KEYCHAIN_SERVICE, any other's (a check's
 * ORBIT_HOME=$(mktemp -d), smoke) its own, named by a hash of the root, so a check never reads or bills the real key.
 * The hash keeps the name to plain characters for `security -i`'s quoted command line.
 */
export const keychainService = (root: string, defaultRoot: string = defaultOrbitHome()): string =>
  resolve(root) === resolve(defaultRoot) ? KEYCHAIN_SERVICE : `${KEYCHAIN_SERVICE} ${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12)}`

/** `security`'s arguments that print the key saved under `service` (exit 44 when there is none). */
export const keychainReadArgs = (service: string): readonly string[] => ['find-generic-password', '-s', service, '-a', KEYCHAIN_ACCOUNT, '-w']
/** `security`'s exit when the item is not there (errSecItemNotFound). */
const NOT_FOUND = 44


/** The saved key: read (null when none), saved over any before it, and removed (already gone is fine). */
export interface Keychain {
  /** `security`'s arguments that print the key: what Codex's auth command runs (route.ts). */
  readonly readArgs: readonly string[]
  read(): Promise<string | null>
  save(key: string): Promise<void>
  remove(): Promise<void>
}

interface Ran {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs `bin` with `args` and `stdin`, waiting on the process itself (no clock): resolves with its exit and output. */
function run(bin: string, args: readonly string[], stdin = ''): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    // A child that exits before reading its stdin closes the pipe: its exit says what happened, not the write.
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}

/** What `security` said on its last line of stderr, or its exit code. */
const said = (ran: Ran): string => ran.stderr.trim().split('\n').pop()?.replace(/^security: /, '') || `security exited ${ran.code}`

/** The Keychain item `service` names, through `bin` (Apple's `security` unless a test gives a stand-in). */
export function createKeychain(service: string, bin = SECURITY_BIN): Keychain {
  // The service is quoted into a `security -i` line; only letters, digits and spaces may reach it.
  if (!/^[\w ]+$/.test(service)) throw new Error(`Not a Keychain service Orbit makes: ${service}`)
  const readArgs = keychainReadArgs(service)
  return {
    readArgs,
    async read() {
      const ran = await run(bin, readArgs)
      if (ran.code === NOT_FOUND) return null
      if (ran.code !== 0) throw new Error(`Could not read the OpenRouter key from the Keychain: ${said(ran)}`)
      return ran.stdout.trim() || null
    },
    async save(key) {
      if (!OPENROUTER_KEY_PATTERN.test(key)) throw new Error(NOT_AN_OPENROUTER_KEY)
      const ran = await run(bin, ['-i'], `add-generic-password -U -s "${service}" -a ${KEYCHAIN_ACCOUNT} -w "${key}"\n`)
      // Only the exit: `security -i` may repeat the command line, key and all, on stderr.
      if (ran.code !== 0) throw new Error(`Could not save the OpenRouter key in the Keychain (security exited ${ran.code})`)
    },
    async remove() {
      const ran = await run(bin, ['delete-generic-password', '-s', service, '-a', KEYCHAIN_ACCOUNT])
      if (ran.code !== 0 && ran.code !== NOT_FOUND) throw new Error(`Could not remove the OpenRouter key from the Keychain: ${said(ran)}`)
    },
  }
}
