// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createKeychain } from '../../../src/main/openrouter/keychain'
import { NOT_AN_OPENROUTER_KEY } from '../../../src/shared/openrouter'
import { executable } from '../../fixtures/nodeLauncher'

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef'

/**
 * A stand-in for Apple's `security`, so the real Keychain is never touched: it keeps the one item in a file under
 * FAKE_SECURITY_DIR, writes each run's arguments and stdin beside it, and exits as `security` does (44: no item).
 * FAKE_SECURITY_FAIL makes every run fail with exit 51 and a message on stderr.
 */
const FAKE_SECURITY = executable(
  'security',
  [
    '#!/bin/sh',
    'd="$FAKE_SECURITY_DIR"',
    'printf "%s\\n" "$@" > "$d/argv"',
    'cat > "$d/stdin"',
    'if [ -n "$FAKE_SECURITY_FAIL" ]; then echo "security: The user name or passphrase you entered is not correct." >&2; exit 51; fi',
    'case "$1" in',
    '  -i)',
    '    key=$(sed -n \'s/^add-generic-password -U -s "Orbit OpenRouter" -a openrouter -w "\\(.*\\)"$/\\1/p\' "$d/stdin")',
    '    [ -n "$key" ] || exit 1',
    '    printf "%s" "$key" > "$d/item"; exit 0 ;;',
    '  find-generic-password)',
    '    [ -f "$d/item" ] || { echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44; }',
    '    cat "$d/item"; echo; exit 0 ;;',
    '  delete-generic-password)',
    '    [ -f "$d/item" ] || exit 44',
    '    rm "$d/item"; exit 0 ;;',
    'esac',
    'exit 2',
    '',
  ].join('\n'),
)

let dir: string
const argv = () => readFileSync(join(dir, 'argv'), 'utf8').trimEnd().split('\n')
const stdin = () => readFileSync(join(dir, 'stdin'), 'utf8')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-security-'))
  process.env['FAKE_SECURITY_DIR'] = dir
})
afterEach(() => {
  delete process.env['FAKE_SECURITY_DIR']
  delete process.env['FAKE_SECURITY_FAIL']
  rmSync(dir, { recursive: true, force: true })
})

describe('createKeychain', () => {
  it('saves the key through security -i on stdin, never in its arguments, and reads it back', async () => {
    const keychain = createKeychain('Orbit OpenRouter', FAKE_SECURITY)
    await keychain.save(KEY)
    expect(argv()).toEqual(['-i'])
    expect(argv().join(' ')).not.toContain(KEY)
    expect(stdin()).toBe(`add-generic-password -U -s "Orbit OpenRouter" -a openrouter -w "${KEY}"\n`)
    expect(await keychain.read()).toBe(KEY)
    expect(argv()).toEqual(['find-generic-password', '-s', 'Orbit OpenRouter', '-a', 'openrouter', '-w'])
  })

  it('reads no key as null (exit 44), and removes it, a removal of none being fine too', async () => {
    const keychain = createKeychain('Orbit OpenRouter', FAKE_SECURITY)
    expect(await keychain.read()).toBeNull()
    writeFileSync(join(dir, 'item'), KEY)
    await keychain.remove()
    expect(argv()).toEqual(['delete-generic-password', '-s', 'Orbit OpenRouter', '-a', 'openrouter'])
    expect(existsSync(join(dir, 'item'))).toBe(false)
    await expect(keychain.remove()).resolves.toBeUndefined()
    expect(await keychain.read()).toBeNull()
  })

  it('refuses a service name that could break out of the quoted security -i line, and takes the ones Orbit makes', () => {
    for (const bad of ['Orbit "x"', 'Orbit\nadd-generic-password', 'Orbit; rm', '']) {
      expect(() => createKeychain(bad, FAKE_SECURITY)).toThrow(`Not a Keychain service Orbit makes: ${bad}`)
    }
    expect(() => createKeychain('Orbit OpenRouter abc123', FAKE_SECURITY)).not.toThrow()
    expect(() => createKeychain('Orbit OpenRouter', FAKE_SECURITY)).not.toThrow()
  })

  it('refuses a key that is not one before running security at all', async () => {
    const keychain = createKeychain('Orbit OpenRouter', FAKE_SECURITY)
    await expect(keychain.save(`${KEY}" -w "other`)).rejects.toThrow(NOT_AN_OPENROUTER_KEY)
    expect(existsSync(join(dir, 'argv'))).toBe(false)
  })

  it("a failing security says why on read and removal, and only its exit on a save (never the key)", async () => {
    process.env['FAKE_SECURITY_FAIL'] = '1'
    const keychain = createKeychain('Orbit OpenRouter', FAKE_SECURITY)
    await expect(keychain.read()).rejects.toThrow('Could not read the OpenRouter key from the Keychain: The user name or passphrase you entered is not correct.')
    await expect(keychain.remove()).rejects.toThrow('Could not remove the OpenRouter key from the Keychain: The user name or passphrase you entered is not correct.')
    const err = (await keychain.save(KEY).catch((e: Error) => e)) as Error
    expect(err.message).toBe('Could not save the OpenRouter key in the Keychain (security exited 51)')
  })
})
