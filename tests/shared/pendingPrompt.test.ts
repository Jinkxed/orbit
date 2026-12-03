import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describePending } from '../../src/shared/pendingPrompt'

const codexCommand = (command: string | null) => ({
  kind: 'approval' as const,
  prompt: { method: 'item/commandExecution/requestApproval', params: { command, cwd: '/tmp/probe' } },
})

describe('describePending: Codex command session scope', () => {
  // docs/feasibility.md, Approvals: acceptForSession on `touch a.txt` let the same command run again without a
  // prompt, while `touch b.txt` in the same thread raised a new approval. The grant is the exact command string.
  it('names the exact command the session grant covers, not a wider class of commands', () => {
    const view = describePending(codexCommand("/bin/zsh -lc 'touch a.txt'"))
    expect(view).toMatchObject({ kind: 'approval', title: 'Run a command', sessionScope: "/bin/zsh -lc 'touch a.txt'" })
  })

  it('falls back to "This command" when the request carries no command text', () => {
    expect(describePending(codexCommand(null))).toMatchObject({ sessionScope: 'This command' })
  })
})

describe('describePending: empty paths', () => {
  it('a file change shows an empty path as a literal "" instead of dropping it', () => {
    const view = describePending({ kind: 'approval', prompt: { method: 'item/fileChange/requestApproval', params: {}, paths: ['', '/b'] } })
    expect(view.kind === 'approval' && view.details).toEqual([{ code: '""' }, { code: '/b' }])
  })

  it('a permissions request shows an empty path beside the others, never hiding a grant', () => {
    const permissions = { fileSystem: { read: ['/r'], write: [''] } }
    const view = describePending({ kind: 'approval', prompt: { method: 'item/permissions/requestApproval', params: { permissions } } })
    expect(view.kind === 'approval' && view.details).toEqual([
      { label: 'Read', code: '/r' },
      { label: 'Write', code: '""' },
    ])
  })
})

describe('describePending: Gemini (ACP session/request_permission)', () => {
  // Real requests agy 1.5.22 sent: write_file and run_command in probe-turn.raw.jsonl, edit_file from a later probe. The
  // adapter stores each as { method, params } with params verbatim.
  const fixtures = join(__dirname, '../fixtures/gemini')
  const requests = [
    ...readFileSync(join(fixtures, 'probe-turn.raw.jsonl'), 'utf8').split('\n'),
    readFileSync(join(fixtures, 'permission-edit-file.json'), 'utf8'),
  ]
    .filter((l) => l.includes('"session/request_permission"'))
    .map((l) => JSON.parse(l) as { method: string; params: { toolCall: { name: string } } })
  const stored = (name: string) => {
    const req = requests.find((r) => r.params.toolCall.name === name)!
    return { kind: 'approval' as const, prompt: { method: req.method, params: req.params } }
  }

  it('shows a command as the exact command line, with its description, and offers no session grant', () => {
    expect(describePending(stored('run_command'))).toEqual({
      kind: 'approval',
      title: 'Run a command',
      details: [{ code: 'cat hello.txt' }],
      cwd: null,
      reason: 'Read hello.txt contents',
      sessionScope: null,
    })
  })

  it("titles a new file's write Write and its absolute path, then shows the path and how many lines it writes", () => {
    expect(describePending(stored('write_file'))).toEqual({
      kind: 'approval',
      title: 'Write /tmp/orbit-acp-probe/ws/hello.txt',
      details: [{ code: '/tmp/orbit-acp-probe/ws/hello.txt' }, { label: 'Writes 1 line' }],
      cwd: null,
      reason: null,
      sessionScope: null,
    })
  })

  it('titles an edit Edit and its absolute path, then shows the path and how many lines it replaces with how many', () => {
    expect(describePending(stored('edit_file'))).toMatchObject({
      title: 'Edit /tmp/orbit-acp-t3/ws/notes.txt',
      details: [{ code: '/tmp/orbit-acp-t3/ws/notes.txt' }, { label: 'Replaces 3 lines with 3 lines' }],
      sessionScope: null,
    })
  })

  it("never titles an edit with agy's title, a path relative to agy's own folder, unless it names no absolute path", () => {
    const edit = (toolCall: Record<string, unknown>) =>
      describePending({ kind: 'approval', prompt: { method: 'session/request_permission', params: { toolCall } } })
    const write = { kind: 'edit', name: 'write_file', title: 'File ../../../tmp/w/hello.txt', locations: [{ path: '/private/tmp/w/hello.txt' }] }
    expect(edit(write)).toMatchObject({ title: 'Write /private/tmp/w/hello.txt', details: [{ code: '/private/tmp/w/hello.txt' }] })
    // The raw input's path (as agy was asked) comes before the location agy resolved.
    expect(edit({ ...write, rawInput: { TargetFile: '/tmp/w/hello.txt' } })).toMatchObject({ title: 'Write /tmp/w/hello.txt' })
    expect(edit({ kind: 'edit', name: 'edit_file', title: 'File notes.txt', rawInput: { Path: 'notes.txt' } })).toMatchObject({ title: 'File notes.txt' })
  })

  it("falls back to the paths a call names when it has no command or diff, and keeps a command's own title when it differs", () => {
    const read = { kind: 'read', title: 'File big.txt', locations: [{ path: '/w/big.txt' }], rawInput: { Path: '/w/big.txt' } }
    expect(describePending({ kind: 'approval', prompt: { method: 'session/request_permission', params: { toolCall: read } } })).toMatchObject({
      title: 'File big.txt',
      details: [{ code: '/w/big.txt' }],
      sessionScope: null,
    })
    const run = { kind: 'execute', title: 'Build', rawInput: { CommandLine: 'pnpm build' } }
    expect(describePending({ kind: 'approval', prompt: { method: 'session/request_permission', params: { toolCall: run } } })).toMatchObject({
      title: 'Build',
      details: [{ code: 'pnpm build' }],
    })
  })
})
