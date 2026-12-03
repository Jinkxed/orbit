import { describe, expect, it } from 'vitest'
import { addShellItems, type ThreadItem } from '../../src/shared/thread'
import {
  shellCommand,
  shellContext,
  joinShellMessages,
  shellOutput,
  splitShellBlocks,
  withShellContext,
  type ShellRun,
} from '../../src/shared/shell'

const run = (over: Partial<ShellRun> = {}): ShellRun => ({
  id: 's1',
  command: 'git status',
  stdout: '',
  stderr: '',
  exitCode: 0,
  signal: null,
  error: null,
  stopped: false,
  running: false,
  ...over,
})

describe('shellCommand', () => {
  it('reads a message that starts with ! as the command after it', () => {
    expect(shellCommand('! curl -fsSL https://example/install.sh | bash')).toBe('curl -fsSL https://example/install.sh | bash')
    expect(shellCommand('!ls -la')).toBe('ls -la')
    expect(shellCommand('  !  pwd  ')).toBe('pwd')
  })

  it('is empty for a bare !, and null for any other message', () => {
    expect(shellCommand('!')).toBe('')
    expect(shellCommand('Run ! later')).toBeNull()
    expect(shellCommand('hello!')).toBeNull()
  })
})

describe('shellOutput', () => {
  it('a command that succeeded shows its output only', () => {
    expect(shellOutput(run({ stdout: 'clean\n', stderr: '' }))).toEqual({ stdout: 'clean', stderr: '' })
  })

  it('a failing command shows its stderr and its exit code', () => {
    expect(shellOutput(run({ stderr: 'zsh:1: command not found: nope\n', exitCode: 127 }))).toEqual({
      stdout: '',
      stderr: 'zsh:1: command not found: nope\nExit code 127',
    })
  })

  it('a stopped command and one that could not start say so', () => {
    expect(shellOutput(run({ exitCode: null, signal: 'SIGKILL', stopped: true })).stderr).toBe('Stopped')
    expect(shellOutput(run({ exitCode: null, signal: 'SIGSEGV' })).stderr).toBe('Ended by SIGSEGV')
    expect(shellOutput(run({ exitCode: null, error: 'spawn /bin/nosh ENOENT' })).stderr).toBe('Could not run: spawn /bin/nosh ENOENT')
  })

  it('a running command has no status yet', () => {
    expect(shellOutput(run({ running: true, exitCode: null, stdout: 'partial' }))).toEqual({ stdout: 'partial', stderr: '' })
  })
})

describe('shellContext', () => {
  it('formats each command as Claude Code records it, escaping only what could close a tag', () => {
    const text = shellContext([
      run({ command: 'pnpm build 2>&1 | tail', stdout: '<b>ok</b> </bash-stdout>\n' }),
      run({ id: 's2', command: 'nope', stderr: 'zsh:1: command not found: nope\n', exitCode: 127 }),
    ])
    expect(text).toBe(
      [
        '<bash-input>pnpm build 2>&1 | tail</bash-input><bash-stdout><b>ok</b> &lt;/bash-stdout></bash-stdout><bash-stderr></bash-stderr>',
        '<bash-input>nope</bash-input><bash-stdout></bash-stdout><bash-stderr>zsh:1: command not found: nope\nExit code 127</bash-stderr>',
      ].join('\n'),
    )
  })

  it('goes before the message it rides with; a message without runs is unchanged', () => {
    expect(withShellContext([run({ stdout: 'ok' })], 'What changed?')).toBe(
      '<bash-input>git status</bash-input><bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>\n\nWhat changed?',
    )
    expect(withShellContext([], 'What changed?')).toBe('What changed?')
  })
})

describe('splitShellBlocks', () => {
  it("keeps the words' own layout after the blocks: an indented code block stays one", () => {
    expect(splitShellBlocks(withShellContext([run()], '    const x = 1\nDone?  '))).toMatchObject({ text: '    const x = 1\nDone?' })
  })

  it('drops the spaces before words on the line the blocks end on', () => {
    expect(splitShellBlocks(`${shellContext([run()])}  why?`)).toMatchObject({ text: 'why?' })
  })
})

describe('joinShellMessages', () => {
  it("puts every message's leading shell blocks first, in order, then their words; one message stays as it is", () => {
    const first = withShellContext([run({ command: 'ls', stdout: 'a\n' })], 'Look')
    const second = withShellContext([run({ command: 'pwd', stdout: '/r\n' })], 'and this <bash-input>quoted</bash-input>')
    const joined = joinShellMessages([first, 'Plain words', second])
    expect(splitShellBlocks(joined)).toEqual({
      tags: [
        { kind: 'input', value: 'ls' },
        { kind: 'stdout', value: 'a' },
        { kind: 'stderr', value: '' },
        { kind: 'input', value: 'pwd' },
        { kind: 'stdout', value: '/r' },
        { kind: 'stderr', value: '' },
      ],
      text: 'Look\n\nPlain words\n\nand this <bash-input>quoted</bash-input>',
    })
    // Words keep their own layout: an indented code block stays one.
    expect(joinShellMessages(['Plain', '    const x = 1', withShellContext([run()], '    indented')])).toBe(
      `${shellContext([run()])}\n\nPlain\n\n    const x = 1\n\n    indented`,
    )
    // A message with no blocks joins as it was written.
    expect(joinShellMessages(['First line  ', '\nSecond'])).toBe('First line  \n\n\nSecond')
    expect(joinShellMessages([first])).toBe(first)
    expect(joinShellMessages([])).toBe('')
  })
})

describe('addShellItems', () => {
  /** A message's shell items, as the thread adds them, and the rest of its text. */
  const read = (text: string, items: ThreadItem[] = []) => {
    const rest = addShellItems(items, 'u', text, null)
    return { shells: items.flatMap((i) => (i.kind === 'shell' ? [{ command: i.command, stdout: i.stdout, stderr: i.stderr }] : [])), text: rest }
  }

  it('reads back what shellContext wrote, and the message after it', () => {
    const runs = [run({ command: 'echo "<b>" && ls', stdout: '<b>\na.ts' }), run({ command: 'nope', stderr: 'not found', exitCode: 127 })]
    expect(read(withShellContext(runs, 'What changed?'))).toEqual({
      shells: [
        { command: 'echo "<b>" && ls', stdout: '<b>\na.ts', stderr: '' },
        { command: 'nope', stdout: '', stderr: 'not found\nExit code 127' },
      ],
      text: 'What changed?',
    })
  })

  it("reads the desktop app's one-line record and the terminal's input-only line", () => {
    expect(read('<bash-input>kill 1</bash-input><bash-stdout>kill: no such process</bash-stdout><bash-stderr></bash-stderr>')).toEqual({
      shells: [{ command: 'kill 1', stdout: 'kill: no such process', stderr: '' }],
      text: '',
    })
    expect(read('<bash-input>git status</bash-input>')).toEqual({ shells: [{ command: 'git status', stdout: '', stderr: '' }], text: '' })
  })

  it('output on a line of its own joins the command before it; with none before, it stands alone', () => {
    const items: ThreadItem[] = []
    addShellItems(items, 'u1', '<bash-input>git status</bash-input>', null)
    expect(read('<bash-stdout>on branch main</bash-stdout><bash-stderr></bash-stderr>', items).shells).toEqual([
      { command: 'git status', stdout: 'on branch main', stderr: '' },
    ])
    expect(read('<bash-stdout>on branch main</bash-stdout><bash-stderr></bash-stderr>')).toEqual({
      shells: [{ command: null, stdout: 'on branch main', stderr: '' }],
      text: '',
    })
  })

  it('reads output that names a closing tag, and blocks whose brackets a live session neutralized', () => {
    expect(read(shellContext([run({ command: 'cat x', stdout: 'a </bash-stdout> b' })])).shells).toEqual([{ command: 'cat x', stdout: 'a </bash-stdout> b', stderr: '' }])
    expect(read('[bash-input]ls[/bash-input][bash-stdout]a.ts[/bash-stdout][bash-stderr][/bash-stderr]\n\nNext')).toEqual({
      shells: [{ command: 'ls', stdout: 'a.ts', stderr: '' }],
      text: 'Next',
    })
  })

  it('reads only the blocks a message opens with: tags quoted further on are words, and escaped bracket forms read back', () => {
    const typed = 'Why does <bash-input>ls</bash-input> show up as text?'
    expect(read(typed)).toEqual({ shells: [], text: typed })
    const out = 'see [/bash-stdout] and <bash-input>x</bash-input> here'
    expect(read(withShellContext([run({ command: 'cat notes', stdout: out })], 'Explain'))).toEqual({
      shells: [{ command: 'cat notes', stdout: out, stderr: '' }],
      text: 'Explain',
    })
  })

  it('leaves a message without shell blocks as it is', () => {
    expect(read('Plain words <b>here</b>')).toEqual({ shells: [], text: 'Plain words <b>here</b>' })
  })
})
