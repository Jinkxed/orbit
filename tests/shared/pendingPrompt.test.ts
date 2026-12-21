import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ARGUMENT_CHARS, describePending, DOT_CONFIRMATION_CHANGED } from '../../src/shared/pendingPrompt'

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

  it('shows a command as the exact command line, with its description, then its other arguments, and offers no session grant', () => {
    expect(describePending(stored('run_command'))).toEqual({
      kind: 'approval',
      title: 'Run a command',
      details: [{ code: 'cat hello.txt' }, { label: 'WaitMsBeforeAsync', code: '5000' }],
      cwd: null,
      reason: 'Read hello.txt contents',
      sessionScope: null,
      decisions: { accept: 'Allow once', decline: 'Deny' },
    })
  })

  it("titles a new file's write Write and its absolute path, then shows the path, how many lines it writes and what", () => {
    expect(describePending(stored('write_file'))).toEqual({
      kind: 'approval',
      title: 'Write /tmp/orbit-acp-probe/ws/hello.txt',
      details: [
        { code: '/tmp/orbit-acp-probe/ws/hello.txt' },
        { label: 'Writes 1 line' },
        { label: 'Content', code: 'orbit\n' },
        { label: 'Overwrite', code: 'true' },
      ],
      cwd: null,
      reason: null,
      sessionScope: null,
      decisions: { accept: 'Allow once', decline: 'Deny' },
    })
  })

  it('titles an edit Edit and its absolute path, then shows the path, how many lines it replaces with how many, and the text', () => {
    expect(describePending(stored('edit_file'))).toMatchObject({
      title: 'Edit /tmp/orbit-acp-t3/ws/notes.txt',
      details: [
        { code: '/tmp/orbit-acp-t3/ws/notes.txt' },
        { label: 'Replaces 3 lines with 3 lines' },
        { label: 'Replacement', code: 'a\nB\nc' },
        { label: 'Target', code: 'a\nb\nc' },
      ],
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
    expect(view).toMatchObject({ decisions: { accept: 'Allow once', decline: 'Deny' } })
    expect(view).not.toHaveProperty('acceptBlocked')
  })
})

describe('describePending: every argument of the call', () => {
  const claude = (tool_name: string, input: Record<string, unknown>) =>
    describePending({ kind: 'approval', prompt: { tool_name, input } })

  it('an MCP call lists every argument by name, where before it showed only its name', () => {
    const input = { channel: '#launch-room', text: 'Shipping at noon', thread: { ts: '1700000000.000100' }, unfurl: false }
    expect(claude('mcp__chat__send_message', input)).toMatchObject({
      title: 'mcp__chat__send_message',
      details: [
        { label: 'channel', code: '#launch-room' },
        { label: 'text', code: 'Shipping at noon' },
        { label: 'thread', code: '{\n  "ts": "1700000000.000100"\n}' },
        { label: 'unfurl', code: 'false' },
      ],
    })
  })

  it('shows what the call acts on first, unnamed, then every other argument by name, an empty one as ""', () => {
    expect(claude('Grep', { pattern: 'TODO', path: '/work/src', glob: '' })).toMatchObject({
      details: [{ code: '/work/src' }, { label: 'pattern', code: 'TODO' }, { label: 'glob', code: '""' }],
    })
  })

  it("a Write shows its content; content past the cap is cut with the cut stated, never silently", () => {
    const short = claude('Write', { file_path: '/work/notes.md', content: '# Notes\n' })
    expect(short).toMatchObject({ details: [{ code: '/work/notes.md' }, { label: 'content', code: '# Notes\n' }] })
    const content = 'é'.repeat(ARGUMENT_CHARS + 2345)
    const view = claude('Write', { file_path: '/work/big.txt', content })
    if (view.kind !== 'approval') throw new Error('not an approval')
    const [path, written] = view.details
    expect(path).toEqual({ code: '/work/big.txt' })
    expect(written!.label).toBe('content')
    expect(written!.code).toBe('é'.repeat(ARGUMENT_CHARS))
    expect(written!.note).toBe('First 10,000 of 12,345 characters')
  })

  it('an Edit shows the text it replaces and the text it writes', () => {
    expect(claude('Edit', { file_path: '/work/a.ts', old_string: 'let a = 1', new_string: 'const a = 1', replace_all: true })).toMatchObject({
      details: [
        { code: '/work/a.ts' },
        { label: 'old_string', code: 'let a = 1' },
        { label: 'new_string', code: 'const a = 1' },
        { label: 'replace_all', code: 'true' },
      ],
    })
  })

  it('writes out a direction override and every other invisible character, in the target, arguments, title and reason', () => {
    const view = describePending({
      kind: 'approval',
      prompt: { tool_name: 'Bash\u200b', input: { command: 'rm -rf ./build \u202e#gnp.tahc', note: 'a\u{E0041}b' }, description: 'Clean\u2066 up' },
    })
    expect(view).toMatchObject({
      title: 'Bash\\u{200b}',
      details: [{ code: 'rm -rf ./build \\u{202e}#gnp.tahc' }, { label: 'note', code: 'a\\u{e0041}b' }],
      reason: 'Clean\\u{2066} up',
    })
  })

  it("a Gemini MCP call lists its arguments, not only the agent's title", () => {
    const toolCall = { kind: 'other', name: 'send_message', title: 'chat: send_message', rawInput: { channel: '#ops', text: 'Deploy done' } }
    expect(describePending({ kind: 'approval', prompt: { method: 'session/request_permission', params: { toolCall } } })).toMatchObject({
      title: 'chat: send_message',
      details: [
        { label: 'channel', code: '#ops' },
        { label: 'text', code: 'Deploy done' },
      ],
    })
  })

  it('a Codex file change shows each file with its diff, and an older request with its paths alone', () => {
    const fileChange = (extra: Record<string, unknown>) =>
      describePending({ kind: 'approval', prompt: { method: 'item/fileChange/requestApproval', params: {}, paths: ['/w/a.ts', '/w/b.ts'], ...extra } })
    expect(fileChange({ changes: [{ path: '/w/a.ts', diff: '-a\n+b\n' }, { path: '/w/b.ts', diff: '' }] })).toMatchObject({
      details: [{ code: '/w/a.ts' }, { label: 'diff', code: '-a\n+b\n' }, { code: '/w/b.ts' }],
    })
    expect(fileChange({})).toMatchObject({ details: [{ code: '/w/a.ts' }, { code: '/w/b.ts' }] })
  })

  it('a Codex file change names an add or a delete, and where a moved file goes', () => {
    const view = describePending({
      kind: 'approval',
      prompt: {
        method: 'item/fileChange/requestApproval',
        params: {},
        changes: [
          { path: '/w/notes.md', kind: { type: 'update', move_path: '/w/archive/notes.md' }, diff: '-a\n+b\n' },
          { path: '/w/old.md', kind: { type: 'delete' }, diff: '' },
          { path: '/w/new.md', kind: { type: 'add' }, diff: '+hello\n' },
          { path: '/w/same.md', kind: { type: 'update', move_path: null }, diff: '' },
        ],
      },
    })
    expect(view).toMatchObject({
      details: [
        { code: '/w/notes.md' },
        { label: 'move_path', code: '/w/archive/notes.md' },
        { label: 'diff', code: '-a\n+b\n' },
        { code: '/w/old.md' },
        { label: 'kind', code: 'delete' },
        { code: '/w/new.md' },
        { label: 'kind', code: 'add' },
        { label: 'diff', code: '+hello\n' },
        { code: '/w/same.md' },
      ],
    })
  })
})
