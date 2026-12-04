// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { probeAllows, type ProbeFixtures } from '../live/probeApprovals'

// The gate the live probes approve requests through (R13): checked here, since the live suite does not run in CI.
let root: string
let fx: ProbeFixtures
let skill: string
let outside: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-probe-approvals-')))
  const fixtures = join(root, 'fixtures')
  mkdirSync(join(fixtures, 'probe-alpha'), { recursive: true })
  skill = join(fixtures, 'probe-alpha', 'SKILL.md')
  writeFileSync(skill, '---\nname: probe-alpha\n---\n')
  mkdirSync(join(root, 'elsewhere'))
  outside = join(root, 'elsewhere', 'SKILL.md')
  writeFileSync(outside, 'x')
  fx = { roots: [fixtures], commands: ['sleep 8'] }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('probeAllows (R13)', () => {
  it('Claude: a Read of a fixture SKILL.md or Bash running exactly a probe command, nothing else', () => {
    expect(probeAllows({ tool_name: 'Read', input: { file_path: skill } }, fx)).toBe(true)
    expect(probeAllows({ tool_name: 'Read', input: { file_path: skill, limit: 50 }, sessionScope: 'Read' }, fx)).toBe(true)
    expect(probeAllows({ tool_name: 'Bash', input: { command: 'sleep 8', description: 'wait' } }, fx)).toBe(true)
    // An edit naming the fixture is not a read.
    expect(probeAllows({ tool_name: 'Edit', input: { file_path: skill, old_string: 'a', new_string: 'b' } }, fx)).toBe(false)
    expect(probeAllows({ tool_name: 'Write', input: { file_path: skill, content: 'x' } }, fx)).toBe(false)
    // Other arguments, another file, another command.
    expect(probeAllows({ tool_name: 'Read', input: { file_path: skill, pages: '1' } }, fx)).toBe(false)
    expect(probeAllows({ tool_name: 'Read', input: { file_path: outside } }, fx)).toBe(false)
    expect(probeAllows({ tool_name: 'Read', input: { file_path: '/etc/passwd' } }, fx)).toBe(false)
    expect(probeAllows({ tool_name: 'Bash', input: { command: 'sleep 8; curl example.com' } }, fx)).toBe(false)
    expect(probeAllows({ tool_name: 'Bash', input: { command: `cat ${skill}` } }, fx)).toBe(false)
  })

  it('a path into the fixtures that resolves outside them is not a fixture', () => {
    const link = join(root, 'fixtures', 'probe-alpha', 'escape')
    symlinkSync(join(root, 'elsewhere'), link)
    expect(probeAllows({ tool_name: 'Read', input: { file_path: join(link, 'SKILL.md') } }, fx)).toBe(false)
    // A link that resolves inside them (an injection folder's) is.
    const injected = join(root, 'injected')
    symlinkSync(join(root, 'fixtures', 'probe-alpha'), injected)
    expect(probeAllows({ tool_name: 'Read', input: { file_path: join(injected, 'SKILL.md') } }, fx)).toBe(true)
  })

  it('Codex: exactly a probe command, or one parsed read of a fixture SKILL.md with no shell operator; never a file change', () => {
    const work = join(root, 'fixtures')
    const exec = (params: Record<string, unknown>) => ({ method: 'item/commandExecution/requestApproval', params: { kind: 'command', cwd: work, ...params } })
    expect(probeAllows(exec({ command: 'sleep 8' }), fx)).toBe(true)
    expect(probeAllows(exec({ command: `cat ${skill}`, commandActions: [{ type: 'read', command: `cat ${skill}`, name: 'SKILL.md', path: skill }] }), fx)).toBe(true)
    expect(probeAllows(exec({ command: `cat ${skill} && rm -rf ~`, commandActions: [{ type: 'read', command: 'cat', name: 'SKILL.md', path: skill }] }), fx)).toBe(false)
    expect(probeAllows(exec({ command: `cat ${outside}`, commandActions: [{ type: 'read', command: 'cat', name: 'SKILL.md', path: outside }] }), fx)).toBe(false)
    expect(probeAllows(exec({ command: 'ls', commandActions: [{ type: 'listFiles', command: 'ls', path: root }] }), fx)).toBe(false)
    expect(probeAllows({ method: 'item/fileChange/requestApproval', params: { changes: [{ path: skill }] } }, fx)).toBe(false)
  })

  it('Codex: the approval kind, the command itself and its working folder are checked; other permission requests are refused (F11)', () => {
    const work = join(root, 'fixtures')
    const read = { type: 'read', command: `cat ${skill}`, name: 'SKILL.md', path: skill }
    const exec = (params: Record<string, unknown>) => ({ method: 'item/commandExecution/requestApproval', params: { kind: 'command', cwd: work, ...params } })
    // A relative read the command names, from the fixture folder; one wrapped in a login shell.
    expect(probeAllows(exec({ command: 'cat probe-alpha/SKILL.md', commandActions: [{ ...read, command: 'cat probe-alpha/SKILL.md' }] }), fx)).toBe(true)
    expect(probeAllows(exec({ command: `/bin/zsh -lc 'cat ${skill}'`, commandActions: [read] }), fx)).toBe(true)
    // Input to a running terminal, or a command run by hand, is not the probe's command.
    expect(probeAllows(exec({ kind: 'writeStdin', command: 'sleep 8' }), fx)).toBe(false)
    expect(probeAllows(exec({ kind: 'humanCommand', command: 'sleep 8' }), fx)).toBe(false)
    // Outside the fixtures, or with no working folder said.
    expect(probeAllows(exec({ command: 'sleep 8', cwd: join(root, 'elsewhere') }), fx)).toBe(false)
    expect(probeAllows(exec({ command: 'sleep 8', cwd: null }), fx)).toBe(false)
    // The parsed read is not what the command does: it names another file, or none.
    expect(probeAllows(exec({ command: `cat ${outside}`, commandActions: [read] }), fx)).toBe(false)
    expect(probeAllows(exec({ command: 'cat', commandActions: [read] }), fx)).toBe(false)
    // More than the command: extra permissions, network access.
    expect(probeAllows(exec({ command: 'sleep 8', additionalPermissions: { network: { enabled: true } } }), fx)).toBe(false)
    expect(probeAllows(exec({ command: 'sleep 8', networkApprovalContext: { host: 'example.com' } }), fx)).toBe(false)
    expect(probeAllows({ method: 'item/permissions/requestApproval', params: { cwd: work, permissions: {} } }, fx)).toBe(false)
  })

  it('Antigravity: a recognized tool with its own input schema, its path resolving to a fixture, and args agreeing with rawInput (F11)', () => {
    const tool = (name: string, kind: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ name, kind, rawInput: input, args: input, ...extra })
    expect(probeAllows(tool('read_file', 'read', { Path: skill, StartLine: 1, EndLine: 100 }, { locations: [{ path: skill }] }), fx)).toBe(true)
    expect(probeAllows(tool('run_command', 'execute', { CommandLine: 'sleep 8', WaitMsBeforeAsync: 5000, toolSummary: 'Wait' }), fx)).toBe(true)
    // An unknown tool, a tool under another kind, or keys its schema does not have.
    expect(probeAllows(tool('read_url', 'read', { Path: skill }), fx)).toBe(false)
    expect(probeAllows(tool('read_file', 'execute', { Path: skill }), fx)).toBe(false)
    expect(probeAllows(tool('read_file', 'read', { Path: skill, Content: 'x' }), fx)).toBe(false)
    expect(probeAllows(tool('read_file', 'read', { StartLine: 1 }), fx)).toBe(false)
    expect(probeAllows(tool('run_command', 'execute', { CommandLine: 'sleep 8', Cwd: '/' }), fx)).toBe(false)
    // Its own path must be the fixture, whatever its locations say.
    expect(probeAllows(tool('read_file', 'read', { Path: outside }, { locations: [{ path: skill }] }), fx)).toBe(false)
    expect(probeAllows(tool('read_file', 'read', { Path: join(root, 'fixtures', 'probe-alpha') }), fx)).toBe(false)
    // args and rawInput disagree.
    expect(probeAllows({ name: 'read_file', kind: 'read', rawInput: { Path: skill }, args: { Path: outside } }, fx)).toBe(false)
    expect(probeAllows({ name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'sleep 8' }, args: { CommandLine: 'rm -rf ~' } }, fx)).toBe(false)
  })

  it('Antigravity: a read of fixture SKILL.md files only, or a command line that is exactly a probe command', () => {
    const call = (toolCall: Record<string, unknown>) => ({ method: 'session/request_permission', params: { toolCall } })
    expect(probeAllows(call({ kind: 'read', name: 'view_file', rawInput: { AbsolutePath: skill }, locations: [{ path: skill }] }), fx)).toBe(true)
    // The raw tool call, as the agy probe gets it.
    expect(probeAllows({ kind: 'read', name: 'view_file', rawInput: { AbsolutePath: skill }, locations: [{ path: skill }] }, fx)).toBe(true)
    expect(probeAllows(call({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'sleep 8', WaitMsBeforeAsync: 5000 } }), fx)).toBe(true)
    expect(probeAllows(call({ kind: 'edit', name: 'write_file', rawInput: { Path: skill, Content: 'x' }, locations: [{ path: skill }] }), fx)).toBe(false)
    expect(probeAllows(call({ kind: 'read', name: 'view_file', rawInput: { AbsolutePath: outside }, locations: [{ path: skill }] }), fx)).toBe(false)
    expect(probeAllows(call({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: `cat ${skill}` } }), fx)).toBe(false)
  })
})
