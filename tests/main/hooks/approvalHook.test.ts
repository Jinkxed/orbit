// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { applyApprovalHook, approvalHookInfo, type ApprovalHookPaths, everyHooksFile, managesUserHooks, setApprovalHook } from '../../../src/main/hooks/approvalHook'
import { forwarderCommand, LEGACY_SIGNAL_TAG, ORBIT_HOOK_TAG } from '../../../src/main/hooks/claudeSettings'
import { openDb } from '../../../src/main/store/db'
import { getSetting } from '../../../src/main/store/settings'

let root: string
let paths: ApprovalHookPaths
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-approval-hook-'))
  paths = {
    hooksDir: join(root, 'orbit', 'hooks'),
    signalsDir: join(root, 'orbit', 'signals', 'claude'),
    settingsPath: join(root, 'claude', 'settings.json'),
    socketPath: join(root, 'orbit', 'run', 'approvals.sock'),
    codexHooksPath: join(root, 'codex', 'hooks.json'),
    codexConfigPath: join(root, 'codex', 'config.toml'),
  }
  db = openDb(join(root, 'orbit.db'))
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

const settingsText = () => readFileSync(paths.settingsPath, 'utf8')
const codexText = () => readFileSync(paths.codexHooksPath, 'utf8')
type Entry = { matcher?: string; hooks: { type?: string; command: string; timeout?: number }[] }
const claudeHooks = () => JSON.parse(settingsText()).hooks as Record<string, Entry[]>
const codexHooks = () => JSON.parse(codexText()).hooks as Record<string, Entry[]>
const orbitOf = (entries: Entry[] = []) => entries.filter((e) => e.hooks.some((h) => h.command.includes(ORBIT_HOOK_TAG)))
/** The forwarder file builds before the inline forwarder wrote, and their commands ran. */
const oldForwarder = () => join(paths.hooksDir, 'orbit-approval-forwarder.pl')
/** An entry as those builds installed it, running oldForwarder. */
const fileEntry = (provider: 'claude' | 'codex', mode: string, matcher = '*') => ({
  matcher,
  hooks: [{ type: 'command', command: `/usr/bin/perl '${oldForwarder()}' '${paths.socketPath}' ${provider} ${mode} ${ORBIT_HOOK_TAG}${provider === 'codex' ? ' trust-0123abcd' : ''}` }],
})
const MINE = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-permission-audit' }] }
/** The user's settings with Orbit's file-based entries beside their own, as an older build left them. */
function installOld(): void {
  mkdirSync(join(root, 'claude'), { recursive: true })
  mkdirSync(join(root, 'codex'), { recursive: true })
  writeFileSync(
    paths.settingsPath,
    JSON.stringify({
      model: 'opus',
      hooks: { Notification: [fileEntry('claude', `notify '${paths.signalsDir}'`, 'permission_prompt')], PermissionRequest: [MINE, fileEntry('claude', 'approve 1800')] },
    }),
  )
  writeFileSync(paths.codexHooksPath, JSON.stringify({ hooks: { PermissionRequest: [MINE, fileEntry('codex', 'approve 30')] } }))
}

describe('managesUserHooks', () => {
  it('only a launch on the real data root (ORBIT_HOME unset) manages the hooks', () => {
    expect(managesUserHooks({})).toBe(true)
    expect(managesUserHooks({ ORBIT_HOME: '/tmp/orbit-acceptance', ORBIT_OUTSIDE_WATCH: '1' })).toBe(false)
    expect(managesUserHooks({ ORBIT_HOME: '/tmp/orbit-smoke', ORBIT_SMOKE: '1' })).toBe(false)
    // `pnpm smoke` sets only ORBIT_SMOKE; the app picks its temp ORBIT_HOME itself, after this is read.
    expect(managesUserHooks({ ORBIT_SMOKE: '1' })).toBe(false)
  })
})

describe('everyHooksFile', () => {
  it('names the hooks files this launch uses and each provider\'s default, once each', () => {
    const defaults = [join(homedir(), '.claude', 'settings.json'), join(homedir(), '.codex', 'hooks.json')]
    expect(everyHooksFile(paths)).toEqual([paths.settingsPath, paths.codexHooksPath, ...defaults])
    expect(everyHooksFile({ ...paths, settingsPath: defaults[0]!, codexHooksPath: defaults[1]! })).toEqual(defaults)
  })
})

describe('applyApprovalHook for Claude', () => {
  it('on installs the forwarder inline for both events, writing no script, in a settings file it creates 0600', async () => {
    expect(await applyApprovalHook('claude', true, paths)).toEqual({ state: 'installed', path: paths.settingsPath })
    expect(claudeHooks()['Notification']).toEqual([
      { matcher: 'permission_prompt', hooks: [{ type: 'command', command: forwarderCommand(paths.socketPath, 'claude', { notify: paths.signalsDir }), timeout: 10 }] },
    ])
    expect(claudeHooks()['PermissionRequest']).toEqual([
      { matcher: '*', hooks: [{ type: 'command', command: forwarderCommand(paths.socketPath, 'claude', { approve: 1800 }), timeout: 1810 }] },
    ])
    expect(settingsText()).not.toContain(paths.hooksDir)
    expect(existsSync(paths.hooksDir)).toBe(false)
    expect(statSync(paths.settingsPath).mode & 0o777).toBe(0o600)
    expect(await approvalHookInfo('claude', paths)).toEqual({ state: 'installed', path: paths.settingsPath })
  })

  it('migrates an older install: the signal script\'s entry is replaced by the forwarder', async () => {
    const legacyScript = join(root, 'orbit', 'hooks', 'claude-approval-signal.sh')
    mkdirSync(join(root, 'claude'), { recursive: true })
    writeFileSync(
      paths.settingsPath,
      JSON.stringify({ model: 'opus', hooks: { Notification: [{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: `'${legacyScript}' ${LEGACY_SIGNAL_TAG}` }] }] } }),
    )
    await applyApprovalHook('claude', true, paths)
    expect(settingsText()).not.toContain(LEGACY_SIGNAL_TAG)
    expect(settingsText()).not.toContain(JSON.stringify(legacyScript).slice(1, -1))
    expect(claudeHooks()['Notification']).toHaveLength(1)
    expect(JSON.parse(settingsText()).model).toBe('opus')
  })

  it('off removes the hook', async () => {
    await applyApprovalHook('claude', true, paths)
    expect(await applyApprovalHook('claude', false, paths)).toEqual({ state: 'absent', path: paths.settingsPath })
    expect(settingsText()).not.toContain(ORBIT_HOOK_TAG)
    expect(await approvalHookInfo('claude', paths)).toEqual({ state: 'absent', path: paths.settingsPath })
  })
})

describe('applyApprovalHook for Codex', () => {
  it('installs the forwarder inline in Codex\'s hooks file with a 30 s wait, needing trust', async () => {
    expect(await applyApprovalHook('codex', true, paths)).toEqual({ state: 'needs_trust', path: paths.codexHooksPath })
    expect(codexText()).not.toContain(oldForwarder())
    expect(statSync(paths.codexHooksPath).mode & 0o777).toBe(0o600)
    expect(JSON.parse(codexText())).toEqual({
      hooks: {
        PermissionRequest: [
          // The command, then the trust epoch (codexHooks.ts) inside its shell comment.
          { matcher: '*', hooks: [{ type: 'command', command: expect.stringMatching(/ trust-[0-9a-f]{8}$/), timeout: 40 }] },
        ],
      },
    })
    expect(codexText()).toContain(JSON.stringify(`${forwarderCommand(paths.socketPath, 'codex', { approve: 30 })} trust-`).slice(0, -1))
    expect(await approvalHookInfo('codex', paths)).toEqual({ state: 'needs_trust', path: paths.codexHooksPath })
  })

  it('off removes Orbit\'s entry; it never touches Claude\'s settings', async () => {
    await applyApprovalHook('codex', true, paths)
    expect(await applyApprovalHook('codex', false, paths)).toEqual({ state: 'absent', path: paths.codexHooksPath })
    expect(codexText()).not.toContain(ORBIT_HOOK_TAG)
    expect(() => settingsText()).toThrow()
  })
})

describe('applyApprovalHook over an install whose commands ran the forwarder file', () => {
  it('replaces each provider\'s entries with one inline entry, and keeps the user\'s', async () => {
    installOld()
    await applyApprovalHook('claude', true, paths)
    expect(orbitOf(claudeHooks()['Notification'])).toHaveLength(1)
    expect(orbitOf(claudeHooks()['PermissionRequest'])).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: forwarderCommand(paths.socketPath, 'claude', { approve: 1800 }), timeout: 1810 }] }])
    expect(claudeHooks()['PermissionRequest']![0]).toEqual(MINE)
    expect(JSON.parse(settingsText()).model).toBe('opus')
    expect(settingsText()).not.toContain(oldForwarder())
    await applyApprovalHook('codex', true, paths)
    expect(codexHooks()['PermissionRequest']![0]).toEqual(MINE)
    expect(orbitOf(codexHooks()['PermissionRequest'])).toHaveLength(1)
    expect(codexText()).not.toContain(oldForwarder())
    // The next launch changes nothing.
    const [claudeNow, codexNow] = [settingsText(), codexText()]
    await applyApprovalHook('claude', true, paths)
    await applyApprovalHook('codex', true, paths)
    expect([settingsText(), codexText()]).toEqual([claudeNow, codexNow])
  })

  it('off removes the file-based entries too, the user\'s kept', async () => {
    installOld()
    expect(await applyApprovalHook('claude', false, paths)).toEqual({ state: 'absent', path: paths.settingsPath })
    expect(await applyApprovalHook('codex', false, paths)).toEqual({ state: 'absent', path: paths.codexHooksPath })
    expect(claudeHooks()).toEqual({ Notification: [], PermissionRequest: [MINE] })
    expect(codexHooks()).toEqual({ PermissionRequest: [MINE] })
  })
})

describe('setApprovalHook', () => {
  it('applies the hook, then saves its provider\'s setting, and returns the hook as it now is', async () => {
    expect(await setApprovalHook(db, 'claude', false, paths)).toEqual({ state: 'absent', path: paths.settingsPath })
    expect(getSetting(db, 'claude.approval_hook')).toBe('off')
    expect(await setApprovalHook(db, 'claude', true, paths)).toEqual({ state: 'installed', path: paths.settingsPath })
    expect(getSetting(db, 'claude.approval_hook')).toBe('on')
    expect(settingsText()).toContain(ORBIT_HOOK_TAG)
    expect(await setApprovalHook(db, 'codex', false, paths)).toEqual({ state: 'absent', path: paths.codexHooksPath })
    expect(getSetting(db, 'codex.approval_hook')).toBe('off')
    expect(getSetting(db, 'claude.approval_hook')).toBe('on')
  })

  it('saves nothing when applying fails', async () => {
    // The settings file's folder cannot be written: writing the settings fails.
    const locked = join(root, 'locked')
    mkdirSync(locked, { mode: 0o500 })
    chmodSync(locked, 0o500)
    await expect(setApprovalHook(db, 'claude', true, { ...paths, settingsPath: join(locked, 'settings.json') })).rejects.toThrow()
    chmodSync(locked, 0o700)
    expect(getSetting(db, 'claude.approval_hook')).toBeNull()
  })

  it('without paths only saves the setting and returns null', async () => {
    expect(await setApprovalHook(db, 'claude', false, null)).toBeNull()
    expect(getSetting(db, 'claude.approval_hook')).toBe('off')
    expect(await setApprovalHook(db, 'codex', true, null)).toBeNull()
    expect(getSetting(db, 'codex.approval_hook')).toBe('on')
  })
})

describe('approvalHookInfo', () => {
  it('shows a path under home with ~', async () => {
    expect((await approvalHookInfo('claude', { ...paths, settingsPath: join(homedir(), 'nonexistent-orbit-test', 'settings.json') })).path).toBe(
      '~/nonexistent-orbit-test/settings.json',
    )
  })
})

describe('applyApprovalHook ordering', () => {
  it('runs overlapping applies one at a time, so the last pick wins', async () => {
    const [first, second] = await Promise.all([applyApprovalHook('claude', true, paths), applyApprovalHook('claude', false, paths)])
    expect(first.state).toBe('installed')
    expect(second.state).toBe('absent')
    expect(settingsText()).not.toContain(ORBIT_HOOK_TAG)
  })
})
