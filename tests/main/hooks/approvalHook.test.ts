// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { applyApprovalHook, approvalHookInfo, type ApprovalHookPaths, managesUserHooks, setApprovalHook } from '../../../src/main/hooks/approvalHook'
import { forwarderCommand, LEGACY_SIGNAL_TAG, ORBIT_HOOK_TAG } from '../../../src/main/hooks/claudeSettings'
import { openDb } from '../../../src/main/store/db'
import { getSetting } from '../../../src/main/store/settings'

const FORWARDER = readFileSync(resolve(__dirname, '../../../resources/hooks/orbit-approval-forwarder.pl'), 'utf8')

let root: string
let paths: ApprovalHookPaths
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-approval-hook-'))
  paths = {
    signalsDir: join(root, 'orbit', 'signals', 'claude'),
    settingsPath: join(root, 'claude', 'settings.json'),
    forwarderPath: join(root, 'orbit', 'hooks', 'orbit-approval-forwarder.pl'),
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
const claudeHooks = () => JSON.parse(settingsText()).hooks as Record<string, { matcher: string; hooks: { command: string; timeout: number }[] }[]>

describe('managesUserHooks', () => {
  it('only a launch on the real data root (ORBIT_HOME unset) manages the hooks', () => {
    expect(managesUserHooks({})).toBe(true)
    expect(managesUserHooks({ ORBIT_HOME: '/tmp/orbit-acceptance', ORBIT_OUTSIDE_WATCH: '1' })).toBe(false)
    expect(managesUserHooks({ ORBIT_HOME: '/tmp/orbit-smoke', ORBIT_SMOKE: '1' })).toBe(false)
    // `pnpm smoke` sets only ORBIT_SMOKE; the app picks its temp ORBIT_HOME itself, after this is read.
    expect(managesUserHooks({ ORBIT_SMOKE: '1' })).toBe(false)
  })
})

describe('applyApprovalHook for Claude', () => {
  it('on writes the forwarder (0755) and installs it for both events', async () => {
    expect(await applyApprovalHook('claude', true, paths)).toEqual({ state: 'installed', path: paths.settingsPath })
    expect(readFileSync(paths.forwarderPath, 'utf8')).toBe(FORWARDER)
    expect(statSync(paths.forwarderPath).mode & 0o777).toBe(0o755)
    expect(claudeHooks()['Notification']).toEqual([
      { matcher: 'permission_prompt', hooks: [{ type: 'command', command: forwarderCommand(paths.forwarderPath, paths.socketPath, 'claude', { notify: paths.signalsDir }), timeout: 10 }] },
    ])
    expect(claudeHooks()['PermissionRequest']).toEqual([
      { matcher: '*', hooks: [{ type: 'command', command: forwarderCommand(paths.forwarderPath, paths.socketPath, 'claude', { approve: 1800 }), timeout: 1810 }] },
    ])
    expect(await approvalHookInfo('claude', paths)).toEqual({ state: 'installed', path: paths.settingsPath })
  })

  it('migrates an older install: the signal script goes and its entry is replaced by the forwarder', async () => {
    const legacyScript = join(root, 'orbit', 'hooks', 'claude-approval-signal.sh')
    mkdirSync(join(root, 'orbit', 'hooks'), { recursive: true })
    mkdirSync(join(root, 'claude'), { recursive: true })
    writeFileSync(legacyScript, '#!/bin/sh\n')
    writeFileSync(
      paths.settingsPath,
      JSON.stringify({ model: 'opus', hooks: { Notification: [{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: `'${legacyScript}' ${LEGACY_SIGNAL_TAG}` }] }] } }),
    )
    await applyApprovalHook('claude', true, paths)
    expect(existsSync(legacyScript)).toBe(false)
    expect(settingsText()).not.toContain(LEGACY_SIGNAL_TAG)
    expect(claudeHooks()['Notification']).toHaveLength(1)
    expect(JSON.parse(settingsText()).model).toBe('opus')
  })

  it('off removes the hook', async () => {
    await applyApprovalHook('claude', true, paths)
    expect(await applyApprovalHook('claude', false, paths)).toEqual({ state: 'absent', path: paths.settingsPath })
    expect(settingsText()).not.toContain(ORBIT_HOOK_TAG)
    expect(await approvalHookInfo('claude', paths)).toEqual({ state: 'absent', path: paths.settingsPath })
  })

  it('rewrites a forwarder whose content differs, and leaves an unchanged one alone', async () => {
    await applyApprovalHook('claude', true, paths)
    const mtime = statSync(paths.forwarderPath).mtimeMs
    await new Promise((r) => setTimeout(r, 20))
    await applyApprovalHook('claude', true, paths)
    expect(statSync(paths.forwarderPath).mtimeMs).toBe(mtime)
    writeFileSync(paths.forwarderPath, 'old')
    await applyApprovalHook('claude', true, paths)
    expect(readFileSync(paths.forwarderPath, 'utf8')).toBe(FORWARDER)
    expect(statSync(paths.forwarderPath).mode & 0o777).toBe(0o755)
  })
})

describe('applyApprovalHook for Codex', () => {
  const codexText = () => readFileSync(paths.codexHooksPath, 'utf8')

  it('on writes the forwarder and installs it in Codex\'s hooks file with a 30 s wait, needing trust', async () => {
    expect(await applyApprovalHook('codex', true, paths)).toEqual({ state: 'needs_trust', path: paths.codexHooksPath })
    expect(readFileSync(paths.forwarderPath, 'utf8')).toBe(FORWARDER)
    expect(JSON.parse(codexText())).toEqual({
      hooks: {
        PermissionRequest: [
          // The command, then the trust epoch (codexHooks.ts) inside its shell comment.
          { matcher: '*', hooks: [{ type: 'command', command: expect.stringMatching(/ trust-[0-9a-f]{8}$/), timeout: 40 }] },
        ],
      },
    })
    expect(codexText()).toContain(JSON.stringify(`${forwarderCommand(paths.forwarderPath, paths.socketPath, 'codex', { approve: 30 })} trust-`).slice(0, -1))
    expect(await approvalHookInfo('codex', paths)).toEqual({ state: 'needs_trust', path: paths.codexHooksPath })
  })

  it('off removes Orbit\'s entry; it never touches Claude\'s settings', async () => {
    await applyApprovalHook('codex', true, paths)
    expect(await applyApprovalHook('codex', false, paths)).toEqual({ state: 'absent', path: paths.codexHooksPath })
    expect(codexText()).not.toContain(ORBIT_HOOK_TAG)
    expect(() => settingsText()).toThrow()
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
    // The forwarder's folder is a file: writing the forwarder fails.
    writeFileSync(join(root, 'blocker'), '')
    await expect(setApprovalHook(db, 'claude', true, { ...paths, forwarderPath: join(root, 'blocker', 'fwd.pl') })).rejects.toThrow()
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
