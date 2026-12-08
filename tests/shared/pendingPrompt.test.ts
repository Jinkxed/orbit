import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { describePending, DOT_CONFIRMATION_CHANGED, promptVersion } from '../../src/shared/pendingPrompt'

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
      decisions: { accept: 'Allow', decline: 'Deny' },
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
      decisions: { accept: 'Allow', decline: 'Deny' },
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

describe('describePending: ChatGPT dot confirmation', () => {
  const dot = (body: unknown) => describePending({ kind: 'approval', prompt: { dot: body } })
  const email = {
    title: 'Send an email',
    message: 'Book the Harbor Room for Thursday.',
    details: [
      { label: 'To', value: 'events@harbor.example' },
      { label: 'Subject', value: 'Harbor Room booking' },
    ],
  }

  it('shows its title, its message, then each row as its label over its exact value; Approve answers it with acceptContent', () => {
    expect(dot({ ...email, acceptContent: { approved: true } })).toEqual({
      kind: 'approval',
      title: 'Send an email',
      details: [
        { label: 'Book the Harbor Room for Thursday.' },
        { label: 'To', code: 'events@harbor.example' },
        { label: 'Subject', code: 'Harbor Room booking' },
      ],
      cwd: null,
      reason: null,
      sessionScope: null,
      decisions: { accept: 'Approve', decline: 'Decline' },
    })
  })

  it('says the confirmation changed on the version that replaced one Chad answered, and nothing on any other', () => {
    const shown = { ...email, fingerprint: 'fp-2', acceptContent: { approved: true } }
    expect(dot({ ...shown, changed: true })).toMatchObject({ reason: DOT_CONFIRMATION_CHANGED, decisions: { accept: 'Approve', decline: 'Decline' } })
    expect(DOT_CONFIRMATION_CHANGED).toBe('This confirmation changed; look at it again')
    expect(dot(shown)).toMatchObject({ reason: null })
    // Only a true flag says it: a stray value is not a change.
    expect(dot({ ...shown, changed: 'yes' })).toMatchObject({ reason: null })
    // The fingerprint is the answer's to check, never shown as a row.
    expect(JSON.stringify(dot(shown))).not.toContain('fp-2')
  })

  it('is not answerable by Approve without acceptContent, or with one that is not an object', () => {
    const blocked = { acceptBlocked: 'Answer this one in ChatGPT' }
    expect(dot(email)).toMatchObject(blocked)
    expect(dot({ ...email, acceptContent: null })).toMatchObject(blocked)
    expect(dot({ ...email, acceptContent: ['yes'] })).toMatchObject(blocked)
  })

  it('titles one without a title Confirm, and is checked before the Codex and Gemini shapes', () => {
    expect(dot({ message: 'Go ahead?' })).toMatchObject({ title: 'Confirm', details: [{ label: 'Go ahead?' }] })
    // A dot prompt that also carries a method (and a question kind) still reads as the dot's confirmation.
    const mixed = describePending({ kind: 'question', prompt: { method: 'session/request_permission', dot: { title: 'Pay', message: 'Pay $12?' } } })
    expect(mixed).toMatchObject({ kind: 'approval', title: 'Pay', details: [{ label: 'Pay $12?' }], acceptBlocked: 'Answer this one in ChatGPT' })
  })

  it('renders a malformed confirmation instead of throwing: valid rows kept, values written out, nothing recognised shown raw', () => {
    const rows = [{ label: 'Count', value: 3 }, 'junk', { value: 'no label' }, { label: 'Empty', value: '' }, null]
    expect(dot({ message: 'Move it?', details: rows })).toMatchObject({
      details: [{ label: 'Move it?' }, { label: 'Count', code: '3' }, { code: 'no label' }, { label: 'Empty' }],
    })
    expect(dot('not an object')).toMatchObject({ kind: 'approval', title: 'Confirm', details: [{ code: '"not an object"' }], acceptBlocked: 'Answer this one in ChatGPT' })
    expect(dot(null)).toMatchObject({ title: 'Confirm', details: [{ code: 'null' }] })
    expect(dot({ details: 'nope', title: 7 })).toMatchObject({ title: 'Confirm', details: [{ code: '{"details":"nope","title":7}' }] })
  })

  it("leaves every other provider's approval on Allow and Deny, with nothing blocking Allow", () => {
    const view = describePending({ kind: 'approval', prompt: { tool_name: 'Bash', input: { command: 'ls' } } })
    expect(view).toMatchObject({ decisions: { accept: 'Allow', decline: 'Deny' } })
    expect(view).not.toHaveProperty('acceptBlocked')
  })
})

describe('promptVersion', () => {
  const shown = { title: 'Send email', message: 'Send it?', details: [{ label: 'To', value: 'sam@example.com' }], fingerprint: 'fp-1', acceptContent: { confirmed: true, to: 'sam' } }

  it("covers everything a dot confirmation's card shows, so a change under the same fingerprint is another version", () => {
    const v = promptVersion({ dot: shown })
    expect(v).toEqual(expect.any(String))
    for (const over of [
      { fingerprint: 'fp-2' },
      { title: 'Send mail' },
      { title: undefined },
      { message: 'Send it now?' },
      { details: [{ label: 'To', value: 'pat@example.com' }] },
      { acceptContent: { confirmed: true, to: 'pat' } },
      { acceptContent: undefined },
    ]) {
      expect(promptVersion({ dot: { ...shown, ...over } })).not.toBe(v)
    }
  })

  it('is the same for the same confirmation whatever its key order, and ignores the changed mark', () => {
    const reordered = { acceptContent: { to: 'sam', confirmed: true }, fingerprint: 'fp-1', details: [{ value: 'sam@example.com', label: 'To' }], message: 'Send it?', title: 'Send email' }
    expect(promptVersion({ dot: reordered })).toBe(promptVersion({ dot: shown }))
    expect(promptVersion({ dot: { ...shown, changed: true } })).toBe(promptVersion({ dot: shown }))
  })

  it('is null for a prompt with no versions', () => {
    expect(promptVersion({ dot: { message: 'Send it?', details: [] } })).toBeNull()
    expect(promptVersion({ tool_name: 'Bash', input: { command: 'npm test' } })).toBeNull()
    expect(promptVersion(null)).toBeNull()
  })
})
