// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import FORWARDER from '../../../resources/hooks/orbit-approval-forwarder.pl?raw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  approvalHookStatus,
  claudeSettingsPath,
  ensureApprovalHook,
  FORWARDER_RUNNER,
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

/** The forwarder as a hook command carries it, base64. */
const B64 = Buffer.from(FORWARDER).toString('base64')
/** perl's arguments before the forwarder's own (FORWARDER_ARGS). */
const PERL = `/usr/bin/perl -MMIME::Base64 -e '${FORWARDER_RUNNER}' '${B64}'`
const SOCK = '/opt/orbit home/run/approvals.sock'
const notify = forwarderCommand(SOCK, 'claude', { notify: "/opt/orbit home/signals/it's" })
const answer = { command: forwarderCommand(SOCK, 'claude', { approve: 1800 }), timeout: 1810 }
/** An entry as builds before the inline forwarder installed it: the command ran a script file in the data root. */
const fileEntry = (event: 'Notification' | 'PermissionRequest', root = '/opt/orbit home') => {
  const tail = event === 'Notification' ? `notify '${root}/signals/claude'` : 'approve 1800'
  const command = `/usr/bin/perl '${root}/hooks/orbit-approval-forwarder.pl' '${root}/run/approvals.sock' claude ${tail} ${ORBIT_HOOK_TAG}`
  return { matcher: event === 'Notification' ? 'permission_prompt' : '*', hooks: [{ type: 'command', command, timeout: event === 'Notification' ? 10 : 1810 }] }
}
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
  it('carries the forwarder itself (the runner, then the script base64), then the quoted paths, the provider, the mode and the tag', () => {
    expect(notify).toBe(`${PERL} '${SOCK}' claude notify '/opt/orbit home/signals/it'\\''s' ${ORBIT_HOOK_TAG}`)
    expect(answer.command).toBe(`${PERL} '${SOCK}' claude approve 1800 ${ORBIT_HOOK_TAG}`)
    expect(Buffer.from(B64, 'base64').toString('utf8')).toBe(FORWARDER)
  })

  it('names no file for perl to run: the only paths it carries are the socket and the signals folder', () => {
    for (const command of [notify, answer.command]) {
      const rest = command.replace(PERL, '<forwarder>')
      expect(rest).toMatch(/^<forwarder> '\/opt\/orbit home\/run\/approvals\.sock' claude /)
      expect(rest).not.toContain('/hooks/')
      expect(rest).not.toContain('.pl')
    }
  })

  it('leaves nothing Claude substitutes in a hook command (${CLAUDE_PROJECT_DIR} and the like)', () => {
    expect(FORWARDER).not.toContain('${')
  })
})

/**
 * The shells the CLIs run a hook command in: Claude `sh -c`; Codex `$SHELL -lc`, whatever the user's login shell is,
 * here with the user's startup files left out, which add nothing to how the command is read.
 */
const SHELLS: { name: string; argv: string[] }[] = [
  { name: 'sh', argv: ['/bin/sh', '-c'] },
  { name: 'zsh', argv: ['/bin/zsh', '-f', '-l', '-c'] },
  { name: 'bash', argv: ['/bin/bash', '--noprofile', '--norc', '-l', '-c'] },
  { name: 'tcsh', argv: ['/bin/tcsh', '-f', '-c'] },
  { name: 'csh', argv: ['/bin/csh', '-f', '-c'] },
]

describe('forwarderCommand through a shell', () => {
  it.each(SHELLS)('in $name, hands perl the runner and the forwarder unchanged, and each path as one argument', ({ argv }) => {
    // printf in perl's place prints each argument the shell hands it, NUL-terminated.
    const sock = join(root, 'Application Support', 'Orbit', 'run', 'approvals.sock')
    const signals = join(root, 'Application Support', 'Orbit', 'signals', "it's claude")
    const args = (command: string) => {
      expect(command.startsWith('/usr/bin/perl ')).toBe(true)
      const out = execFileSync(argv[0]!, [...argv.slice(1), command.replace('/usr/bin/perl ', "printf '%s\\0' ")], { encoding: 'utf8' })
      return out.split('\0').slice(0, -1)
    }
    const perl = ['-MMIME::Base64', '-e', FORWARDER_RUNNER, B64]
    expect(args(forwarderCommand(sock, 'claude', { approve: 1800 }))).toEqual([...perl, sock, 'claude', 'approve', '1800'])
    expect(args(forwarderCommand(sock, 'claude', { notify: signals }))).toEqual([...perl, sock, 'claude', 'notify', signals])
    // Codex's, the trust epoch after the tag inside the comment.
    expect(args(`${forwarderCommand(sock, 'codex', { approve: 30 })} trust-0123abcd`)).toEqual([...perl, sock, 'codex', 'approve', '30'])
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
    const moved = forwarderCommand('/new/a.sock', 'claude', { notify: '/new/signals' })
    await ensureApprovalHook({ settingsPath, notify: moved, answer })
    expect(orbitEntries()).toEqual([{ ...NOTIFY_ENTRY, hooks: [{ type: 'command', command: moved, timeout: 10 }] }])
    expect(hooks()['Notification']![0]).toEqual(OTHER.hooks.Notification[0])
  })

  it('after the data root moved, replaces both entries that ran the old forwarder instead of adding second ones', async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER, null, 2))
    const entries = (root: string) => {
      const sock = `${root}/run/approvals.sock`
      return {
        notify: forwarderCommand(sock, 'claude', { notify: `${root}/signals/claude` }),
        answer: { command: forwarderCommand(sock, 'claude', { approve: 1800 }), timeout: 1810 },
      }
    }
    await ensureApprovalHook({ settingsPath, ...entries('/Users/example/Documents/orbit') })
    const moved = entries('/Users/example/Library/Application Support/Orbit/Data')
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

  it('creates a missing file owner-only (0600)', async () => {
    expect(await approvalHookStatus({ settingsPath })).toBe('absent')
    expect(await install()).toBe('installed')
    expect(read()).toEqual({ hooks: { Notification: [NOTIFY_ENTRY], PermissionRequest: [ANSWER_ENTRY] } })
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600)
  })

  it('keeps the mode of a file that was already there', async () => {
    writeFileSync(settingsPath, JSON.stringify(OTHER), { mode: 0o640 })
    chmodSync(settingsPath, 0o640)
    await install()
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
    await removeApprovalHook({ settingsPath })
    expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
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

  it('removes the entries of a build whose commands ran the forwarder file, and the inline ones, keeping the user\'s', async () => {
    const mine = { ...OTHER, hooks: { ...OTHER.hooks, PermissionRequest: [MINE] } }
    const withOld = { ...mine, hooks: { ...mine.hooks, Notification: [...mine.hooks.Notification, fileEntry('Notification')], PermissionRequest: [MINE, fileEntry('PermissionRequest')] } }
    writeFileSync(settingsPath, JSON.stringify(withOld, null, 2))
    expect(await approvalHookStatus({ settingsPath })).toBe('installed')
    expect(await removeApprovalHook({ settingsPath })).toBe('absent')
    expect(read()).toEqual(mine)
    // Both forms at once (an older entry left beside a new one by hand) go too.
    writeFileSync(settingsPath, JSON.stringify({ ...withOld, hooks: { ...withOld.hooks, PermissionRequest: [...withOld.hooks.PermissionRequest, ANSWER_ENTRY] } }, null, 2))
    await removeApprovalHook({ settingsPath })
    expect(read()).toEqual(mine)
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
