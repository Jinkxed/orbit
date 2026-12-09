import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { recordSent, sentPrompts, TASKS_STORE, threadPrompts } from '../../src/renderer/composer/promptHistory'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { newDraft } from '../../src/renderer/composer/drafts'
import { CommandList, FileList } from '../../src/renderer/composer/useSlashMenu'
import type { FileListing } from '../../src/shared/files'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import type { ThreadItem } from '../../src/shared/thread'
import type { OrbitBridge } from '../../src/shared/types'

// Any composer's box: one shows at a time here, Tell Tasks' named for itself.
const box = () => screen.getByRole<HTMLTextAreaElement>('combobox', { name: /^(Message|Tell Tasks)$/ })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
/** Presses the key and says whether the composer took it (a key it does not use moves the caret as usual). */
const press = (key: 'ArrowUp' | 'ArrowDown', mods: { shiftKey?: boolean; metaKey?: boolean } = {}) => !fireEvent.keyDown(box(), { key, ...mods })
const caretAt = (at: number) => box().setSelectionRange(at, at)

const reply = (prompts: string[], onReply = vi.fn(async () => {})): ComposerMode => ({
  kind: 'reply',
  model: 'claude-opus-5-5',
  provider: 'claude',
  folder: '~/work',
  onReply,
  prompts: () => prompts,
})

const settings: OrbitBridge['settings'] = { get: vi.fn(async () => null), set: vi.fn(async () => {}) }
const start = (onStart = vi.fn(async () => {})): ComposerMode => ({
  kind: 'start',
  onStart,
  folders: vi.fn(async () => ['/Users/me/work/vale']),
  chooseFolder: vi.fn(async () => null),
  settings,
})

describe('prompt history', () => {
  it('a box left while a recalled prompt shows keeps what was typed as its draft, not the recalled prompt', () => {
    const draft = newDraft()
    const view = render(<SessionComposer mode={reply(['Tidy the release script'])} draft={draft} />)
    type('half typed')
    press('ArrowUp')
    expect(box()).toHaveValue('Tidy the release script')
    view.unmount()
    expect(draft.text).toBe('half typed')
    render(<SessionComposer mode={reply(['Tidy the release script'])} draft={draft} />)
    expect(box()).toHaveValue('half typed')
  })

  it('a recalled prompt edited and then left is the draft', () => {
    const draft = newDraft()
    const view = render(<SessionComposer mode={reply(['Tidy the release script'])} draft={draft} />)
    type('half typed')
    press('ArrowUp')
    type('Tidy the release script now')
    view.unmount()
    expect(draft.text).toBe('Tidy the release script now')
  })

  it("Up steps back through the session's prompts, newest first, and Down returns to the draft", () => {
    render(<SessionComposer mode={reply(['Tidy the release script', 'Now run the tests'])} />)
    type('half typed')
    expect(press('ArrowUp')).toBe(true)
    expect(box()).toHaveValue('Now run the tests')
    press('ArrowUp')
    expect(box()).toHaveValue('Tidy the release script')
    // The oldest: Up has nowhere further to go and leaves the key to the caret.
    expect(press('ArrowUp')).toBe(false)
    expect(box()).toHaveValue('Tidy the release script')
    press('ArrowDown')
    expect(box()).toHaveValue('Now run the tests')
    press('ArrowDown')
    expect(box()).toHaveValue('half typed')
    // Back on the draft: Down is the caret's again.
    expect(press('ArrowDown')).toBe(false)
    expect(box()).toHaveValue('half typed')
  })

  it('only steps from the first line (Up) or the last line (Down) of a multi-line box, and never with a modifier', async () => {
    render(<SessionComposer mode={reply(['one line', 'first\nsecond'])} />)
    type('draft\nline two')
    caretAt('draft\nline'.length)
    expect(press('ArrowUp')).toBe(false)
    expect(press('ArrowUp', { shiftKey: true })).toBe(false)
    caretAt(2)
    expect(press('ArrowUp', { metaKey: true })).toBe(false)
    expect(box()).toHaveValue('draft\nline two')
    expect(press('ArrowUp')).toBe(true)
    expect(box()).toHaveValue('first\nsecond')
    // The caret goes to the start, so the next Up keeps going even through a multi-line prompt.
    await waitFor(() => expect(box().selectionStart).toBe(0))
    expect(press('ArrowDown')).toBe(false)
    caretAt('first\nsecond'.length)
    expect(press('ArrowDown')).toBe(true)
    expect(box()).toHaveValue('draft\nline two')
  })

  it('editing a recalled prompt makes it the draft', () => {
    render(<SessionComposer mode={reply(['first', 'second'])} />)
    press('ArrowUp')
    type('second, edited')
    expect(press('ArrowDown')).toBe(false)
    press('ArrowUp')
    expect(box()).toHaveValue('second')
    press('ArrowDown')
    expect(box()).toHaveValue('second, edited')
  })

  it('an empty history leaves the arrows alone', () => {
    render(<SessionComposer mode={reply([])} />)
    type('hello')
    expect(press('ArrowUp')).toBe(false)
    expect(box()).toHaveValue('hello')
  })

  it('the board composer recalls what was sent from any composer, kept across a restart', async () => {
    const onStart = vi.fn(async () => {})
    const { unmount } = render(<SessionComposer mode={start(onStart)} />)
    await screen.findByRole('button', { name: 'Folder: vale' })
    type('  Draft the launch post  ')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(onStart).toHaveBeenCalledTimes(1)
    unmount()
    render(<SessionComposer mode={start()} />)
    press('ArrowUp')
    expect(box()).toHaveValue('Draft the launch post')
  })

  it('a send that fails is not remembered', async () => {
    render(<SessionComposer mode={start(vi.fn(async () => Promise.reject(new Error('No folder'))))} />)
    await screen.findByRole('button', { name: 'Folder: vale' })
    type('Will not go')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByRole('alert')
    expect(sentPrompts()).toEqual([])
  })

  it("a reply is remembered for the board, and a thread recalls its session's prompts, not the board's", async () => {
    recordSent('From the board')
    const onReply = vi.fn(async () => {})
    render(<SessionComposer mode={reply(['In this session'], onReply)} />)
    type('Ship it')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('Ship it', []))
    expect(sentPrompts()).toEqual(['From the board', 'Ship it'])
    press('ArrowUp')
    expect(box()).toHaveValue('In this session')
    expect(press('ArrowUp')).toBe(false)
  })

  it("what is told to Tasks is recalled only in Tasks' box, and Tasks' box recalls nothing else", async () => {
    recordSent('From the board')
    const onTell = vi.fn(async () => ({ reply: null }))
    const tell: ComposerMode = { kind: 'tell', onTell, extraFolders: [], onSetExtraFolders: vi.fn(async () => {}), folders: vi.fn(async () => []), chooseFolder: vi.fn(async () => null) }
    const view = render(<SessionComposer mode={tell} />)
    type('What is due today?')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onTell).toHaveBeenCalledWith('What is due today?', []))
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(sentPrompts()).toEqual(['From the board'])
    expect(sentPrompts(TASKS_STORE)).toEqual(['What is due today?'])
    // Tasks' box: its own message, then nothing older (never the board's).
    expect(press('ArrowUp')).toBe(true)
    expect(box()).toHaveValue('What is due today?')
    expect(press('ArrowUp')).toBe(false)
    view.unmount()

    // A box that starts sessions: the board's prompt, never the one told to Tasks.
    render(<SessionComposer mode={start()} />)
    await screen.findByRole('button', { name: 'Folder: vale' })
    expect(press('ArrowUp')).toBe(true)
    expect(box()).toHaveValue('From the board')
    expect(press('ArrowUp')).toBe(false)
  })

  it('remembers each prompt once, at its latest send, and starts over from a damaged list', () => {
    recordSent('a')
    recordSent('b')
    recordSent('a')
    recordSent('   ')
    expect(sentPrompts()).toEqual(['b', 'a'])
    localStorage.setItem('orbit.composer.sent', '{"not":"a list"}')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(sentPrompts()).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('damaged'))
    warn.mockRestore()
  })

  it('drops the oldest prompts once the list outgrows its size limit, keeping the newest even if it is big', () => {
    recordSent('small and old')
    recordSent('x'.repeat(300_000))
    recordSent('y'.repeat(300_000))
    expect(sentPrompts().map((p) => p[0])).toEqual(['y'])
    recordSent('z'.repeat(600_000))
    expect(sentPrompts().map((p) => p.length)).toEqual([600_000])
  })

  it('Up on the very start of a box that opens with a blank line still recalls', () => {
    render(<SessionComposer mode={reply(['earlier'])} />)
    type('\nsecond line')
    caretAt(0)
    expect(press('ArrowUp')).toBe(true)
    expect(box()).toHaveValue('earlier')
  })

  it('a `!` command is not remembered for the board, where it would be sent as a prompt', async () => {
    const onShell = vi.fn(async () => {})
    render(<SessionComposer mode={{ ...(reply([]) as Extract<ComposerMode, { kind: 'reply' }>), onShell }} />)
    type('!ls -la')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onShell).toHaveBeenCalledWith('ls -la'))
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(sentPrompts()).toEqual([])
  })

  it('a recalled prompt ending in an @ file opens no menu (the caret is at its start), so Enter sends it again', async () => {
    const onReply = vi.fn(async () => {})
    const files = vi.fn(async (): Promise<FileListing> => ({ files: ['src/main/ipc.ts'], truncated: false }))
    render(
      <FileList.Provider value={files}>
        <SessionComposer mode={{ ...(reply(['fix the crash in @src/main/ipc.ts'], onReply) as Extract<ComposerMode, { kind: 'reply' }>), session: { type: 'run', id: 'r1' } }} />
      </FileList.Provider>,
    )
    press('ArrowUp')
    expect(box()).toHaveValue('fix the crash in @src/main/ipc.ts')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Files' })).not.toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('fix the crash in @src/main/ipc.ts', []))
  })

  it('a recalled `/` command keeps the arrows for history: the caret is at its start, out of the word, so no menu opens', async () => {
    const compact = { name: 'compact', description: 'Compact the context', source: 'claude' } as SlashCommand
    const list = vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands: [compact], heldElsewhere: false }))
    render(
      <CommandList.Provider value={list}>
        <SessionComposer mode={{ ...(reply(['/compact', 'fix the build']) as Extract<ComposerMode, { kind: 'reply' }>), session: { type: 'run', id: 'r1' } }} />
      </CommandList.Provider>,
    )
    type('draft')
    press('ArrowUp')
    press('ArrowUp')
    expect(box()).toHaveValue('/compact')
    expect((box() as HTMLTextAreaElement).selectionStart).toBe(0)
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(press('ArrowDown')).toBe(true)
    expect(box()).toHaveValue('fix the build')
    press('ArrowDown')
    expect(box()).toHaveValue('draft')
    // Typed, the menu keeps its arrows.
    type('/comp')
    await screen.findByRole('listbox', { name: 'Commands' })
    press('ArrowUp')
    expect(box()).toHaveValue('/comp')
  })

  it("a session's prompts are Chad's messages and `!` commands, in order, without blanks or repeats", () => {
    expect(
      threadPrompts([
        { kind: 'user', id: 'u1', text: '  Tidy the script\n', at: null },
        { kind: 'assistant', id: 'a1', text: 'Done.', at: null },
        { kind: 'shell', id: 's1', at: null, command: 'git status', stdout: '', stderr: '' },
        { kind: 'user', id: 'u2', text: '\n\n', at: null, images: ['data:image/png;base64,AAAA'] },
        { kind: 'user', id: 'u3', text: 'Again', at: null },
        { kind: 'user', id: 'u4', text: 'Again', at: null },
        { kind: 'shell', id: 's2', at: null, command: null, stdout: 'x', stderr: '' },
      ]),
    ).toEqual(['Tidy the script', '!git status', 'Again'])
  })

  it('a prompt sent again is recalled at its latest place, and replies still waiting come last', () => {
    const items: ThreadItem[] = [
      { kind: 'user', id: 'u1', text: 'run tests', at: null },
      { kind: 'user', id: 'u2', text: 'fix lint', at: null },
      { kind: 'user', id: 'u3', text: 'run tests', at: null },
    ]
    expect(threadPrompts(items, ['  queued one ', 'fix lint'])).toEqual(['run tests', 'queued one', 'fix lint'])
  })
})
