// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProcessInfo } from '../../../src/main/detached'
import { LEFTOVER_SCRIPTS, removeLeftoverScripts } from '../../../src/main/hooks/leftoverScripts'

let root: string
let hooksDir: string
let settingsPath: string
let codexHooksPath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-leftover-scripts-'))
  hooksDir = join(root, 'Application Support', 'Orbit', 'Data', 'hooks')
  settingsPath = join(root, 'claude', 'settings.json')
  codexHooksPath = join(root, 'codex', 'hooks.json')
  mkdirSync(join(root, 'claude'))
  mkdirSync(join(root, 'codex'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const T0 = Date.UTC(2026, 11, 20, 12)
const HOUR = 3_600_000
const script = (name: (typeof LEFTOVER_SCRIPTS)[number]) => join(hooksDir, name)
const [SIGNAL, FORWARDER, RELAY] = LEFTOVER_SCRIPTS

function writeOldScript(path: string): void {
  writeFileSync(path, '#!/usr/bin/perl\n')
  chmodSync(path, 0o755) // A restrictive umask would otherwise create an already marked script.
}

/** The three scripts as an older build left them: 0755, written long before. */
function leaveOldScripts(): void {
  mkdirSync(hooksDir, { recursive: true })
  for (const name of LEFTOVER_SCRIPTS) writeOldScript(script(name))
}

/** A hook entry as older builds wrote it: the forwarder's path shell-quoted in the command. */
const fileHook = (path: string) => JSON.stringify({ hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: `/usr/bin/perl '${path}' sock codex approve 30 # orbit-approval-box` }] }] } })

const proc = (command: string, startedAt: number): ProcessInfo => ({ command, startedAt })

function run(processes: ProcessInfo[], now = T0) {
  const listProcesses = vi.fn(async () => processes)
  return { done: removeLeftoverScripts(hooksDir, [settingsPath, codexHooksPath], listProcesses, now), listProcesses }
}

const left = () => (existsSync(hooksDir) ? readdirSync(hooksDir).sort() : [])

describe('removeLeftoverScripts', () => {
  it('a launch with no leftover reads no hooks file, marks nothing and starts no process', async () => {
    // A hooks file that cannot be read would keep any leftover; with none there is nothing to read it for.
    mkdirSync(join(root, 'codex', 'hooks.json'), { recursive: true })
    const empty = run([])
    expect(await empty.done).toEqual([])
    expect(empty.listProcesses).not.toHaveBeenCalled()
    expect(existsSync(hooksDir)).toBe(false)
    // Orbit's own notes in the folder are not leftovers either.
    mkdirSync(hooksDir, { recursive: true })
    writeFileSync(join(hooksDir, 'codex-trust.json'), '{}')
    const notes = run([])
    expect(await notes.done).toEqual([])
    expect(notes.listProcesses).not.toHaveBeenCalled()
    expect(left()).toEqual(['codex-trust.json'])
  })

  it('removes every leftover once no hooks file names it and no Claude or Codex process predates it', async () => {
    leaveOldScripts()
    writeFileSync(settingsPath, JSON.stringify({ model: 'opus', hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-audit' }] }] } }))
    // Codex's hooks file is missing: nothing in it names a script.
    const { done, listProcesses } = run([proc('/bin/zsh -l', T0 - 48 * HOUR), proc('/Applications/Orbit.app/Contents/MacOS/Orbit', T0 - HOUR)])
    expect((await done).sort()).toEqual([script(SIGNAL), script(FORWARDER), script(RELAY)].sort())
    expect(listProcesses).toHaveBeenCalledTimes(1)
    expect(left()).toEqual([])
  })

  it('keeps one a hooks file still names, or one a hooks file that cannot be read may name, unmarked', async () => {
    leaveOldScripts()
    writeFileSync(settingsPath, fileHook(script(FORWARDER)))
    expect(await run([]).done).toEqual(expect.arrayContaining([script(SIGNAL), script(RELAY)]))
    expect(left()).toEqual([FORWARDER])
    expect(statSync(script(FORWARDER)).mode & 0o777).toBe(0o755)

    // Unnamed now, but Codex's hooks file cannot be read: it is kept, and no process is listed for it.
    writeFileSync(settingsPath, '{}')
    mkdirSync(codexHooksPath)
    const unreadable = run([])
    expect(await unreadable.done).toEqual([])
    expect(unreadable.listProcesses).not.toHaveBeenCalled()
    expect(left()).toEqual([FORWARDER])
  })

  it('finds a path older commands shell-quoted, as a home with an apostrophe has it', async () => {
    hooksDir = join(root, "o'brien", 'hooks')
    leaveOldScripts()
    // As older builds quoted a path for the shell: in single quotes, each ' as '\''.
    const quoted = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`
    expect(quoted(script(FORWARDER))).not.toContain(script(FORWARDER))
    writeFileSync(settingsPath, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: `/usr/bin/perl ${quoted(script(FORWARDER))} sock claude approve 1800` }] }] } }))
    // Codex runs a hook's command in a shell, whose command line carries the quoted path.
    const hook = proc(`/bin/zsh -c /usr/bin/perl ${quoted(script(RELAY))} sock codex approve 30`, T0 + HOUR)
    expect(await run([hook]).done).toEqual([script(SIGNAL)])
    expect(left()).toEqual([FORWARDER, RELAY])
  })

  it('keeps one a running process names on its command line, however recently it started', async () => {
    leaveOldScripts()
    // A Claude run an older build started under a keeper, still running with that build's MCP config.
    const kept = proc(`/Users/me/.local/bin/claude --mcp-config {"mcpServers":{"orbit":{"command":"/usr/bin/perl","args":["${script(RELAY)}","/sock","run-1","86370"]}}}`, T0 + HOUR)
    expect((await run([kept]).done).sort()).toEqual([script(SIGNAL), script(FORWARDER)].sort())
    expect(left()).toEqual([RELAY])
    // Once it has exited, the relay goes too.
    expect(await run([], T0 + 2 * HOUR).done).toEqual([script(RELAY)])
  })

  it('keeps every leftover while a Claude or Codex process started before Orbit first found it unnamed, then removes it', async () => {
    leaveOldScripts()
    // Codex's app-server, started by an older build that may have loaded the forwarder's hook, and a terminal Claude.
    const appServer = proc('/Applications/Codex.app/Contents/Resources/codex app-server --listen unix:///tmp/codex.sock', T0 - 5 * HOUR)
    const terminal = proc('/Users/me/.local/share/claude/versions/2.1.340 --resume abc', T0 - HOUR)
    expect(await run([appServer, terminal]).done).toEqual([])
    // Each is marked: owner-only (still runnable), dated when Orbit first found nothing naming it.
    for (const name of LEFTOVER_SCRIPTS) {
      expect(statSync(script(name)).mode & 0o777).toBe(0o700)
      expect(statSync(script(name)).mtimeMs).toBe(T0)
    }
    // A later launch keeps the mark's date, so a process started since then holds nothing.
    const fresh = proc('/Users/me/.local/share/claude/versions/2.1.340', T0 + HOUR)
    expect(await run([terminal, fresh], T0 + 2 * HOUR).done).toEqual([])
    expect(statSync(script(FORWARDER)).mtimeMs).toBe(T0)
    expect((await run([fresh, proc('codex app-server', T0 + 3 * HOUR)], T0 + 4 * HOUR).done).length).toBe(3)
    expect(left()).toEqual([])
  })

  it('a leftover an older build wrote again (mode back to 0755) is marked afresh, so what that build started holds it', async () => {
    leaveOldScripts()
    expect(await run([proc('claude', T0 - HOUR)]).done).toEqual([])
    // A downgraded build rewrote the forwarder (its mode was not 0755) and started a Claude session after the first mark.
    rmSync(script(FORWARDER))
    writeOldScript(script(FORWARDER))
    const sinceDowngrade = proc('claude', T0 + 2 * HOUR)
    expect((await run([sinceDowngrade], T0 + 3 * HOUR).done).sort()).toEqual([script(SIGNAL), script(RELAY)].sort())
    expect(left()).toEqual([FORWARDER])
    expect(statSync(script(FORWARDER)).mtimeMs).toBe(T0 + 3 * HOUR)
  })

  it('removes nothing when the processes cannot be listed', async () => {
    leaveOldScripts()
    await expect(removeLeftoverScripts(hooksDir, [settingsPath, codexHooksPath], () => Promise.reject(new Error('ps failed')), T0)).rejects.toThrow('ps failed')
    expect(left()).toEqual([...LEFTOVER_SCRIPTS].sort())
  })
})
