// @vitest-environment node
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forwarderCommand } from '../../../src/main/hooks/claudeSettings'
import { codexHookStatus, codexHooksPath, ensureCodexHook, removeCodexHook, trustedHash } from '../../../src/main/hooks/codexHooks'

let root: string
let hooksPath: string
let configPath: string
let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-codex-hooks-'))
  mkdirSync(join(root, 'codex'))
  hooksPath = join(root, 'codex', 'hooks.json')
  configPath = join(root, 'codex', 'config.toml')
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

const COMMAND = forwarderCommand('/o/run/approvals.sock', 'codex', { approve: 30 })
const opts = () => ({ hooksPath, configPath, trustPath: join(root, 'orbit', 'hooks', 'codex-trust.json') })
/** Codex's config with `hash` trusted for group `index` of the hooks file, as Codex writes it once Chad trusts it. */
const trusted = (hash: string, index = 0) =>
  writeFileSync(configPath, `model = "x"\n\n[hooks.state]\n\n[hooks.state."${hooksPath}:permission_request:${index}:0"]\ntrusted_hash = "${hash}"\n`)
const read = () => JSON.parse(readFileSync(hooksPath, 'utf8')) as { description?: string; hooks: Record<string, unknown[]> }
/** Orbit's entry as an older build wrote it: no trust epoch. */
const ORBIT = { matcher: '*', hooks: [{ type: 'command', command: COMMAND, timeout: 40 }] }
/** Orbit's entry as this build writes it: the command, then a trust epoch inside the shell comment. */
const ORBIT_NOW = { matcher: '*', hooks: [{ type: 'command', command: expect.stringMatching(new RegExp(`^${COMMAND.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} trust-[0-9a-f]{8}$`)), timeout: 40 }] }
/** The command of Orbit's entry in the hooks file now. */
const orbitCommand = () => (read().hooks['PermissionRequest']!.at(-1) as typeof ORBIT).hooks[0]!.command
/**
 * Chad trusts the hook in group `index` in Codex: Codex records a hash of the definition, so trusting the same
 * definition twice gives the same hash.
 */
const codexTrusts = (index = 0) => trusted(`sha256:${createHash('sha256').update(JSON.stringify(read().hooks['PermissionRequest']![index])).digest('hex')}`, index)
const OTHER = {
  description: 'my hooks',
  hooks: {
    PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'audit-bash' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }],
  },
}

describe('codexHooksPath', () => {
  it('is $CODEX_HOME/hooks.json, else ~/.codex/hooks.json', () => {
    expect(codexHooksPath({ CODEX_HOME: '/x/codex' })).toBe('/x/codex/hooks.json')
    expect(codexHooksPath({})).toMatch(/\/\.codex\/hooks\.json$/)
  })
})

describe('ensureCodexHook', () => {
  it('creates the file with Orbit\'s one entry; with no trust recorded it needs trust', async () => {
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('needs_trust')
    expect(read()).toEqual({ hooks: { PermissionRequest: [ORBIT_NOW] } })
  })

  it('keeps every other key and entry, puts Orbit\'s last, and does not rewrite an unchanged file', async () => {
    writeFileSync(hooksPath, JSON.stringify(OTHER, null, 2))
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    expect(read()).toEqual({ ...OTHER, hooks: { ...OTHER.hooks, PermissionRequest: [...OTHER.hooks.PermissionRequest, ORBIT_NOW] } })
    // An unchanged definition is not rewritten, so the hash Codex trusted stays the same.
    const mtime = statSync(hooksPath).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    expect(statSync(hooksPath).mtimeMs).toBe(mtime)
  })

  it('replaces an older Orbit entry instead of adding a second', async () => {
    writeFileSync(hooksPath, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'old # orbit-approval-box' }] }] } }))
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    expect(read().hooks['PermissionRequest']).toEqual([ORBIT_NOW])
  })

  it('leaves a file it cannot read untouched', async () => {
    writeFileSync(hooksPath, '{ broken')
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('unreadable')
    expect(readFileSync(hooksPath, 'utf8')).toBe('{ broken')
    writeFileSync(hooksPath, JSON.stringify({ hooks: { PermissionRequest: {} } }))
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('unreadable')
  })

  it('reads as installed once Codex records trust for Orbit\'s entry after Orbit wrote it', async () => {
    writeFileSync(hooksPath, JSON.stringify(OTHER))
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('needs_trust')
    writeFileSync(
      configPath,
      `model = "x"\n\n[hooks.state]\n\n[hooks.state."${hooksPath}:permission_request:1:0"]\ntrusted_hash = "sha256:abc"\n\n[memories]\n`,
    )
    expect(await codexHookStatus(opts())).toBe('installed')
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('installed')
  })

  it('does not take a hash already at Orbit\'s slot when it writes its entry as trust for it (another hook\'s, or an older entry\'s)', async () => {
    writeFileSync(hooksPath, JSON.stringify(OTHER))
    trusted('sha256:someone-else', 1)
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('needs_trust')
    expect(await codexHookStatus(opts())).toBe('needs_trust')
    trusted('sha256:orbit', 1)
    expect(await codexHookStatus(opts())).toBe('installed')
  })

  it('first run of this build (no note): an entry Codex trusts as it is is rewritten once with a trust epoch, and the trust Chad gives it reads installed', async () => {
    writeFileSync(hooksPath, JSON.stringify({ hooks: { PermissionRequest: [ORBIT] } }))
    codexTrusts()
    mkdirSync(join(root, 'orbit', 'hooks'), { recursive: true })
    const note = () => (existsSync(opts().trustPath) ? readFileSync(opts().trustPath, 'utf8') : null)
    const noted = note()
    // A status read before the entry is adopted says so and notes nothing.
    expect(await codexHookStatus(opts())).toBe('needs_trust')
    expect(note()).toBe(noted)
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('needs_trust')
    // Rewritten with a trust epoch: Codex no longer trusts it as it was, and the hash it had stays not-trust.
    expect(read().hooks['PermissionRequest']).toEqual([ORBIT_NOW])
    expect(await codexHookStatus(opts())).toBe('needs_trust')
    // Chad trusts the changed definition in Codex: a new hash.
    codexTrusts()
    expect(await codexHookStatus(opts())).toBe('installed')
    const command = orbitCommand()
    expect(await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })).toBe('installed')
    // The epoch is kept from then on: the trusted definition is not rewritten again.
    expect(orbitCommand()).toBe(command)
  })

  it('needs trust when Orbit\'s entry moves to another group, whose hash was given to another hook', async () => {
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    const mine = read().hooks['PermissionRequest']![0]
    trusted('sha256:orbit', 0)
    expect(await codexHookStatus(opts())).toBe('installed')
    // A hook added ahead of Orbit's: Orbit's entry is group 1 now, where an old trust sits.
    writeFileSync(hooksPath, JSON.stringify({ ...OTHER, hooks: { ...OTHER.hooks, PermissionRequest: [...OTHER.hooks.PermissionRequest, mine] } }))
    writeFileSync(configPath, `[hooks.state."${hooksPath}:permission_request:0:0"]\ntrusted_hash = "sha256:orbit"\n\n[hooks.state."${hooksPath}:permission_request:1:0"]\ntrusted_hash = "sha256:stale"\n`)
    expect(await codexHookStatus(opts())).toBe('needs_trust')
  })

  it('needs trust again once Orbit rewrites its trusted entry (the data root moved), until Chad trusts the new one', async () => {
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    trusted('sha256:old')
    expect(await codexHookStatus(opts())).toBe('installed')
    // The forwarder moved: Codex keeps the old hash, which no longer matches, and stops running the entry.
    const moved = COMMAND.replaceAll('/o/', '/n/')
    expect(await ensureCodexHook({ ...opts(), command: moved, timeout: 40 })).toBe('needs_trust')
    expect(await codexHookStatus(opts())).toBe('needs_trust')
    // Chad trusts it in Codex: a new hash.
    trusted('sha256:new')
    expect(await codexHookStatus(opts())).toBe('installed')
    expect(await ensureCodexHook({ ...opts(), command: moved, timeout: 40 })).toBe('installed')
  })

  it('upgrading from an entry that ran the forwarder file: one inline entry in its place, needing trust once, and again only when a build changes the forwarder', async () => {
    const command = "/usr/bin/perl '/o/hooks/orbit-approval-forwarder.pl' '/o/run/approvals.sock' codex approve 30 # orbit-approval-box trust-0123abcd"
    const fileEntry = { matcher: '*', hooks: [{ type: 'command', command, timeout: 40 }] }
    writeFileSync(hooksPath, JSON.stringify({ ...OTHER, hooks: { ...OTHER.hooks, PermissionRequest: [...OTHER.hooks.PermissionRequest, fileEntry] } }))
    const inline = COMMAND
    expect(await ensureCodexHook({ ...opts(), command: inline, timeout: 40 })).toBe('needs_trust')
    expect(read().hooks['PermissionRequest']).toEqual([...OTHER.hooks.PermissionRequest, { matcher: '*', hooks: [{ type: 'command', command: expect.stringMatching(/ trust-[0-9a-f]{8}$/), timeout: 40 }] }])
    expect(read().hooks['Stop']).toEqual(OTHER.hooks.Stop)
    expect(orbitCommand().startsWith(`${inline} trust-`)).toBe(true)
    codexTrusts(1)
    expect(await codexHookStatus(opts())).toBe('installed')
    expect(await ensureCodexHook({ ...opts(), command: inline, timeout: 40 })).toBe('installed')
    // A later build bundles a changed forwarder: its command differs, so Codex's trust no longer covers it.
    const changed = inline.replace(/'[A-Za-z0-9+/=]{100,}'/, `'${Buffer.from('# a later forwarder\n').toString('base64')}'`)
    expect(changed).not.toBe(inline)
    expect(await ensureCodexHook({ ...opts(), command: changed, timeout: 40 })).toBe('needs_trust')
    expect(await codexHookStatus(opts())).toBe('needs_trust')
    codexTrusts(1)
    expect(await codexHookStatus(opts())).toBe('installed')
  })

  it('needs trust when the entry changed since the trust Orbit saw, even without Orbit making the change', async () => {
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    const mine = read().hooks['PermissionRequest']![0] as typeof ORBIT
    trusted('sha256:old')
    expect(await codexHookStatus(opts())).toBe('installed')
    // Edited by hand (or by an older Orbit): same trusted hash, different entry.
    writeFileSync(hooksPath, JSON.stringify({ hooks: { PermissionRequest: [{ ...mine, hooks: [{ ...mine.hooks[0], timeout: 99 }] }] } }))
    expect(await codexHookStatus(opts())).toBe('needs_trust')
  })
})

describe('removeCodexHook and codexHookStatus', () => {
  it('removes only Orbit\'s entry', async () => {
    writeFileSync(hooksPath, JSON.stringify(OTHER))
    await ensureCodexHook({ ...opts(), command: COMMAND, timeout: 40 })
    expect(await removeCodexHook(opts())).toBe('absent')
    expect(read()).toEqual(OTHER)
    expect(await codexHookStatus(opts())).toBe('absent')
  })

  it('a missing file stays missing', async () => {
    expect(await removeCodexHook(opts())).toBe('absent')
    expect(await codexHookStatus(opts())).toBe('absent')
    expect(() => readFileSync(hooksPath)).toThrow()
  })
})

describe('trustedHash', () => {
  const key = '/h/hooks.json:permission_request:0:0'
  it('finds trusted_hash only inside that hook\'s own table', () => {
    expect(trustedHash(`[hooks.state."${key}"]\ntrusted_hash = "sha256:1"\n`, key)).toBe('sha256:1')
    expect(trustedHash(`[hooks.state."${key}"]\n\n[other]\ntrusted_hash = "sha256:1"\n`, key)).toBeNull()
    expect(trustedHash(`[hooks.state."/h/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:1"\n`, key)).toBeNull()
    expect(trustedHash('', key)).toBeNull()
  })
})
