// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  approvalHookStatus,
  claudeSettingsPath,
  ensureApprovalHook,
  forwarderCommand,
  LEGACY_SIGNAL_TAG,
  ORBIT_HOOK_TAG,
  removeApprovalHook,
} from '../../../src/main/hooks/claudeSettings'
import { claudeConfigDir } from '../../../src/main/providers/claude/configDir'

let root: string
let settingsPath: string
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-claude-settings-'))
  settingsPath = join(root, 'settings.json')
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

const FWD = '/opt/orbit home/hooks/orbit-approval-forwarder.pl'
const SOCK = '/opt/orbit home/run/approvals.sock'
const notify = forwarderCommand(FWD, SOCK, 'claude', { notify: "/opt/orbit home/signals/it's" })
const answer = { command: forwarderCommand(FWD, SOCK, 'claude', { approve: 1800 }), timeout: 1810 }
const install = () => ensureApprovalHook({ settingsPath, notify, answer })

const NOTIFY_ENTRY = { matcher: 'permission_prompt', hooks: [{ type: 'command', command: notify, timeout: 10 }] }
const ANSWER_ENTRY = { matcher: '*', hooks: [{ type: 'command', command: answer.command, timeout: 1810 }] }
/** Orbit's older Notification entry: its separate signal script, as earlier builds installed it. */
const LEGACY_ENTRY = { matcher: 'permission_prompt', hooks: [{ type: 'command', command: `ORBIT_SIGNALS='/o/signals/claude' '/o/hooks/claude-approval-signal.sh' ${LEGACY_SIGNAL_TAG}` }] }
const MINE = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-permission-audit' }] }

const read = () => JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
const hooks = () => read()['hooks'] as Record<string, { hooks: { command: string }[] }[]>
const orbitEntries = (event = 'Notification') => (hooks()[event] ?? []).filter((e) => e.hooks.some((h) => h.command.includes(ORBIT_HOOK_TAG)))

const OTHER = {
  model: 'opus',
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'notify-stop' }] }],
    Notification: [{ matcher: 'permission_prompt|elicitation_dialog', hooks: [{ type: 'command', command: 'other-tool notify' }] }],
  },
}

describe('forwarderCommand', () => {
  it('shell-quotes both paths, carries the provider and the mode, and the tag', () => {
    expect(notify).toBe(`/usr/bin/perl '${FWD}' '${SOCK}' claude notify '/opt/orbit home/signals/it'\\''s' ${ORBIT_HOOK_TAG}`)
    expect(answer.command).toBe(`/usr/bin/perl '${FWD}' '${SOCK}' claude approve 1800 ${ORBIT_HOOK_TAG}`)
  })
})

describe('forwarderCommand through a shell', () => {
  it('hands each path with a space to the forwarder as one argument, as Claude runs the installed command', () => {
    // A stand-in forwarder at a path with a space, printing the arguments it got, one per line.
    const dir = join(root, 'Application Support', 'Orbit', 'hooks')
    mkdirSync(dir, { recursive: true })
    const script = join(dir, 'orbit-approval-forwarder.pl')
    writeFileSync(script, 'print join("\\n", @ARGV), "\\n";\n')
    const sock = join(root, 'Application Support', 'Orbit', 'run', 'approvals.sock')
    const signals = join(root, 'Application Support', 'Orbit', 'signals', "it's claude")
    const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }).split('\n').slice(0, -1)
    expect(run(forwarderCommand(script, sock, 'claude', { approve: 1800 }))).toEqual([sock, 'claude', 'approve', '1800'])
    expect(run(forwarderCommand(script, sock, 'claude', { notify: signals }))).toEqual([sock, 'claude', 'notify', signals])
  })
})

describe('claudeSettingsPath', () => {
  it('is $CLAUDE_CONFIG_DIR/settings.json, else ~/.claude/settings.json', () => {
    expect(claudeSettingsPath({ CLAUDE_CONFIG_DIR: '/x/cfg' })).toBe('/x/cfg/settings.json')
    expect(claudeSettingsPath({})).toMatch(/\/\.claude\/settings\.json$/)
  })

  it('is settings.json in the folder claudeConfigDir names, the one every Claude path is read from', () => {
    for (const env of [{ CLAUDE_CONFIG_DIR: '/x/cfg' }, {}, { CLAUDE_CONFIG_DIR: '' }]) {
      expect(claudeSettingsPath(env)).toBe(join(claudeConfigDir(env), 'settings.json'))
    }
  })
})

describe('ensureApprovalHook', () => {
  it("adds Orbit's two entries next to other hooks and keeps everything else as it was", async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER, null, 2))
    expect(await install()).toBe('installed')
    const after = read() as typeof OTHER & { hooks: { PermissionRequest: unknown[] } }
    expect(after.model).toEqual(OTHER.model)
    expect(after.permissions).toEqual(OTHER.permissions)
    expect(after.hooks.Stop).toEqual(OTHER.hooks.Stop)
    expect(after.hooks.Notification).toEqual([OTHER.hooks.Notification[0], NOTIFY_ENTRY])
    expect(after.hooks.PermissionRequest).toEqual([ANSWER_ENTRY])
    // 2-space JSON formatting.
    expect(readFileSync(settingsPath, 'utf8')).toBe(`${JSON.stringify(after, null, 2)}\n`)
    expect(await approvalHookStatus({ settingsPath })).toBe('installed')
  })

  it('puts its PermissionRequest entry after any already there', async () => {
    writeFileSync(settingsPath, JSON.stringify({ hooks: { PermissionRequest: [MINE] } }))
    await install()
    expect(hooks()['PermissionRequest']).toEqual([MINE, ANSWER_ENTRY])
  })

  it('is idempotent: twice is one entry each, and the second run leaves the file untouched', async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER, null, 2))
    await install()
    const once = readFileSync(settingsPath, 'utf8')
    await install()
    expect(readFileSync(settingsPath, 'utf8')).toBe(once)
    expect(orbitEntries('Notification')).toHaveLength(1)
    expect(orbitEntries('PermissionRequest')).toHaveLength(1)
  })

  it('updates the commands when the paths moved', async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER, null, 2))
    await install()
    const moved = forwarderCommand('/new/fwd.pl', '/new/a.sock', 'claude', { notify: '/new/signals' })
    await ensureApprovalHook({ settingsPath, notify: moved, answer })
    expect(orbitEntries()).toEqual([{ ...NOTIFY_ENTRY, hooks: [{ type: 'command', command: moved, timeout: 10 }] }])
    expect(hooks()['Notification']![0]).toEqual(OTHER.hooks.Notification[0])
  })

  it('after the data root moved, replaces both entries that ran the old forwarder instead of adding second ones', async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER, null, 2))
    const entries = (root: string) => {
      const fwd = `${root}/hooks/orbit-approval-forwarder.pl`
      const sock = `${root}/run/approvals.sock`
      return {
        notify: forwarderCommand(fwd, sock, 'claude', { notify: `${root}/signals/claude` }),
        answer: { command: forwarderCommand(fwd, sock, 'claude', { approve: 1800 }), timeout: 1810 },
      }
    }
    await ensureApprovalHook({ settingsPath, ...entries('/Users/chad/Documents/orbit') })
    const moved = entries('/Users/chad/Library/Application Support/Orbit/Data')
    await ensureApprovalHook({ settingsPath, ...moved })
    expect(orbitEntries('Notification')).toEqual([{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: moved.notify, timeout: 10 }] }])
    expect(orbitEntries('PermissionRequest')).toEqual([{ matcher: '*', hooks: [{ type: 'command', ...moved.answer }] }])
    expect(readFileSync(settingsPath, 'utf8')).not.toContain('/Documents/orbit')
    expect(hooks()['Notification']![0]).toEqual(OTHER.hooks.Notification[0])
  })

  it('moves Orbit\'s older signal entry out, and only that one', async () => {
    writeFileSync(settingsPath, JSON.stringify({ ...OTHER, hooks: { ...OTHER.hooks, Notification: [OTHER.hooks.Notification[0], LEGACY_ENTRY] } }, null, 2))
    await install()
    expect(hooks()['Notification']).toEqual([OTHER.hooks.Notification[0], NOTIFY_ENTRY])
    expect(readFileSync(settingsPath, 'utf8')).not.toContain(LEGACY_SIGNAL_TAG)
  })

  it('creates a missing file', async () => {
    expect(await approvalHookStatus({ settingsPath })).toBe('absent')
    expect(await install()).toBe('installed')
    expect(read()).toEqual({ hooks: { Notification: [NOTIFY_ENTRY], PermissionRequest: [ANSWER_ENTRY] } })
  })

  it('leaves an unparseable file untouched and says unreadable, logging once', async () => {
    writeFileSync(settingsPath, '{ "model": "opus", oops')
    expect(await install()).toBe('unreadable')
    expect(await install()).toBe('unreadable')
    expect(await removeApprovalHook({ settingsPath })).toBe('unreadable')
    expect(await approvalHookStatus({ settingsPath })).toBe('unreadable')
    expect(readFileSync(settingsPath, 'utf8')).toBe('{ "model": "opus", oops')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('treats a file whose hooks are not the shape Claude uses as unreadable', async () => {
    for (const bad of [{ hooks: { Notification: 'nope' } }, { hooks: { PermissionRequest: {} } }]) {
      writeFileSync(settingsPath, JSON.stringify(bad))
      expect(await install()).toBe('unreadable')
      expect(readFileSync(settingsPath, 'utf8')).toBe(JSON.stringify(bad))
    }
  })
})

describe('removeApprovalHook', () => {
  it("deletes only Orbit's entries, its older signal entry too", async () => {
    const mine = { ...OTHER, hooks: { ...OTHER.hooks, PermissionRequest: [MINE] } }
    writeFileSync(settingsPath, JSON.stringify(mine, null, 2))
    await install()
    expect(await removeApprovalHook({ settingsPath })).toBe('absent')
    expect(read()).toEqual(mine)
    expect(await approvalHookStatus({ settingsPath })).toBe('absent')
    writeFileSync(settingsPath, JSON.stringify({ hooks: { Notification: [LEGACY_ENTRY] } }))
    await removeApprovalHook({ settingsPath })
    expect(read()).toEqual({ hooks: { Notification: [] } })
  })

  it('creates nothing when the file is missing', async () => {
    expect(await removeApprovalHook({ settingsPath })).toBe('absent')
    expect(existsSync(settingsPath)).toBe(false)
  })
})

describe('a symlinked settings file', () => {
  it('is written at its target, so the link stays a link', async () => {
    const target = join(root, 'dotfiles', 'claude-settings.json')
    mkdirSync(join(root, 'dotfiles'))
    writeFileSync(target, JSON.stringify(OTHER))
    symlinkSync(target, settingsPath)
    expect(await install()).toBe('installed')
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true)
    expect(orbitEntries()).toHaveLength(1)
    expect(JSON.parse(readFileSync(target, 'utf8'))['model']).toBe('opus')
    expect(await removeApprovalHook({ settingsPath })).toBe('absent')
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true)
    expect(existsSync(target)).toBe(true)
  })
})
