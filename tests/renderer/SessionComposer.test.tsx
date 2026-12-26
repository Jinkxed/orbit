import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { LOCAL } from '../../src/renderer/composer/ComposerShell'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode, ShiftTarget } from '../../src/renderer/composer/SessionComposer'
import { NO_TELL_FOLDER } from '../../src/renderer/composer/TellComposer'
import { NO_SHIFT_FOLDER } from '../../src/renderer/shifts/ShiftLinks'
import type { NewShiftItem, ShiftItem } from '../../src/shared/shifts'
import { newDraft } from '../../src/renderer/composer/drafts'
import { FolderChips, FolderSet, GoneFolders, useExtraFolders } from '../../src/renderer/composer/FolderSet'
import type { ExtraFolderOptions } from '../../src/renderer/composer/FolderSet'
import { useAction } from '../../src/renderer/state/useAction'
import { CommandList, FileList } from '../../src/renderer/composer/useSlashMenu'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { DotProvider } from '../../src/renderer/state/useDot'
import { DOT_PREVIEWS } from '../../src/renderer/fixtures/orbit.fixture'
import { dotDisplayName } from '../../src/shared/dot'
import { everyAgent } from '../../src/shared/agents'
import { CODEX_COMMANDS, ORBIT_COMMANDS } from '../../src/shared/commands'
import { extraFolderGone } from '../../src/shared/extraFolders'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import { setDiscovered } from '../../src/shared/models'
import { pasteFiles } from './helpers'
import { FORK_CONTEXT_AS_OF, FORK_INTO_DOT, FORK_MID_TURN } from '../../src/shared/thread'
import type { ChildDefaults, NewSession } from '../../src/shared/thread'
import type { OrbitBridge } from '../../src/shared/types'
import { deferred } from '../deferred'

function fakeSettings(initial: Record<string, string> = {}): OrbitBridge['settings'] {
  const values = new Map(Object.entries(initial))
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => void values.set(key, value)),
  }
}

function startMode(over: Partial<Extract<ComposerMode, { kind: 'start' }>> = {}): Extract<ComposerMode, { kind: 'start' }> {
  return {
    kind: 'start',
    onStart: vi.fn(async () => {}),
    folders: vi.fn(async () => ['/Users/me/work/harbor', '/Users/me/notes']),
    chooseFolder: vi.fn(async () => '/Users/me/picked'),
    settings: fakeSettings(),
    ...over,
  }
}

const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })

describe('SessionComposer', () => {
  it('Enter sends with the picked model, folder and permissions; Shift+Enter does not', async () => {
    const mode = startMode()
    render(<SessionComposer mode={mode} placeholder="Ask Claude, Codex or Gemini to do anything" />)
    expect(box()).toHaveAttribute('placeholder', 'Ask Claude, Codex or Gemini to do anything')
    // The newest recent folder is the default.
    expect(await screen.findByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    type('Draft the release notes')
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    expect(mode.onStart).not.toHaveBeenCalled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith({
        provider: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        fast: false,
        folder: '/Users/me/work/harbor',
        permissionProfile: 'auto',
        text: 'Draft the release notes',
      }),
    )
    await waitFor(() => expect(box()).toHaveValue(''))
  })

  it('reviews locally without a project and preserves interview choices', async () => {
    const draft = newDraft()
    draft.extraFolders = ['/Users/me/notes']
    draft.delegation = 'balanced'
    const mode = startMode({ interview: true, folders: async () => [], onStart: vi.fn(async () => LOCAL) })
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: Scratch' })
    type('{"schemaVersion":2,"name":"Digest","instructions":"Summarize updates"}')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: 'scratch' }))
    expect(draft.extraFolders).toEqual(['/Users/me/notes'])
    expect(draft.delegation).toBe('balanced')
  })

  it('keeps the latest edit on Home and sends it immediately from the button', async () => {
    const draft = newDraft()
    const mode = startMode()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('First')
    type('First draft')
    type('First revised draft')
    expect(draft.text).toBe('First revised draft')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ text: 'First revised draft' })))
  })

  it('previews each Orbit target once and sends the untouched address and Markdown', async () => {
    const draft = newDraft()
    const mode = startMode()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    const input = box()
    const message = 'See [pricing](orbit://site/book) and orbit://site/book, then orbit://task/finish.'
    type(message)
    const links = within(screen.getByRole('group', { name: 'Orbit links in draft' })).getAllByRole('link')
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAccessibleName('pricing')
    expect(links[1]).toHaveAttribute('data-orbit-link', 'task')
    expect(input).toHaveValue(message)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ text: message })))
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Orbit links in draft' })).toBeNull())
  })

  it('decorates Markdown as it is entered and sends the same multiline source', async () => {
    const draft = newDraft()
    const mode = startMode()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    const input = box() as HTMLTextAreaElement
    const block = (kind: string) => input.parentElement!.querySelector(`[data-markdown-block="${kind}"]`)
    input.focus()
    type('Before\n``')
    expect(block('code')).toBeNull()
    type('Before\n```')
    expect(block('code')).toHaveTextContent('```')
    expect(block('code')?.parentElement).toHaveAttribute('aria-hidden', 'true')

    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true)
    const code = 'Before\n```\n> literal inside code\n```\n>'
    type(code)
    expect(block('code')).toHaveTextContent('> literal inside code')
    expect(block('quote')).toHaveTextContent('>')
    type(code + 'quoted')
    expect(block('quote')).toHaveTextContent('>quoted')
    type(code.slice(0, -1))
    expect(block('quote')).toBeNull()

    const message = code + ' Quoted text'
    const caret = message.indexOf('literal')
    fireEvent.input(input, { target: { value: message, selectionStart: caret, selectionEnd: caret }, inputType: 'insertText' })
    expect(box()).toBe(input)
    expect(input).toHaveFocus()
    expect(input.selectionStart).toBe(caret)
    expect(draft.text).toBe(message)
    input.scrollTop = 40
    fireEvent.scroll(input)
    expect(block('quote')?.parentElement?.scrollTop).toBe(40)
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ text: message })))
    await waitFor(() => expect(block('code')).toBeNull())
  })

  it.each(['Enter', 'Send'])('sends the latest literal 2,000-line draft via %s while decoration is pending', async (via) => {
    const paint = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const geometry = vi.fn()
    Object.defineProperty(HTMLTextAreaElement.prototype, 'createValueRange', { configurable: true, value: geometry })
    const waiting = deferred()
    const draft = newDraft()
    const mode = startMode({ onStart: vi.fn(() => waiting.promise) })
    try {
      render(<SessionComposer mode={mode} draft={draft} />)
      await screen.findByRole('button', { name: 'Folder: harbor' })
      const prefix = '# Heading one ...\n> Example two ..\n'.repeat(1000) + 'end '
      type(prefix)
      type(prefix + '最新')
      expect(draft.text).toBe(prefix + '最新')
      fireEvent.keyDown(box(), { key: 'Enter', isComposing: true, keyCode: 229 })
      expect(mode.onStart).not.toHaveBeenCalled()
      const submit = () => via === 'Enter'
        ? fireEvent.keyDown(box(), { key: 'Enter' })
        : fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      submit()
      submit()
      expect(mode.onStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: prefix + '最新' }))
      expect(paint).toHaveBeenCalled()
      expect(geometry).not.toHaveBeenCalled()
      await act(async () => waiting.resolve())
      expect(box()).toHaveValue('')
    } finally {
      cleanup()
      paint.mockRestore()
      Reflect.deleteProperty(HTMLTextAreaElement.prototype, 'createValueRange')
    }
  })

  it('continues plain Markdown lists through textarea edits and sends the resulting draft on Enter', async () => {
    const draft = newDraft()
    const mode = startMode()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    const input = box() as HTMLTextAreaElement
    input.focus()
    const first = '1. Review the outline'
    const nextLine = () => fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })

    // jsdom has no editing commands. Emit the input event Chromium fires when the edit succeeds.
    const execCommand = vi.fn((_command: string, _showUI?: boolean, inserted = '') => {
      const start = input.selectionStart
      fireEvent.input(input, { target: {
        value: input.value.slice(0, start) + inserted + input.value.slice(input.selectionEnd),
        selectionStart: start + inserted.length,
        selectionEnd: start + inserted.length,
      } })
      return true
    })
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
    try {
      type(first)
      expect(input.parentElement!.querySelector('[data-markdown-block]')).toBeNull()
      input.setSelectionRange(3, 6, 'backward')
      expect(nextLine()).toBe(true)
      expect(execCommand).not.toHaveBeenCalled()
      expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([3, 6, 'backward'])

      input.setSelectionRange(first.length, first.length)
      expect(nextLine()).toBe(false)
      expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '\n2. ')
      expect(draft.text).toBe(first + '\n2. ')
      expect(input.selectionStart).toBe(draft.text.length)
      expect(nextLine()).toBe(false)
      expect(execCommand).toHaveBeenLastCalledWith('delete')
      expect(draft.text).toBe(first + '\n')
      expect(input.selectionStart).toBe(draft.text.length)
      expect(mode.onStart).not.toHaveBeenCalled()

      type(first + '\nDone')
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ text: first + '\nDone' })))
    } finally {
      Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('keeps edits made while a shell command is starting', async () => {
    let finish!: () => void
    const onShell = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    render(<SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: null, onReply: vi.fn(), onShell }} />)
    type('!git')
    type('!git status\n> redirected.txt')
    expect(box().parentElement!.querySelector('[data-markdown-block]')).toBeNull()
    type('!git status')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onShell).toHaveBeenCalledWith('git status')
    type('next message')
    await act(async () => finish())
    expect(box()).toHaveValue('next message')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onShell).toHaveBeenCalledTimes(1)
  })

  it('IME composition never sends', () => {
    const mode = startMode()
    render(<SessionComposer mode={mode} />)
    type('ni hao')
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 })
    expect(mode.onStart).not.toHaveBeenCalled()
  })

  it('send is off while blank, while a send is in flight, and while blocked (with the reason)', async () => {
    let finish: () => void = () => {}
    const onReply = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    const { rerender } = render(<SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply }} />)
    const send = () => screen.getByRole('button', { name: 'Send' })
    expect(send()).toBeDisabled()
    type('   ')
    expect(send()).toBeDisabled()
    type('Next step')
    expect(send()).toBeEnabled()
    fireEvent.click(send())
    await waitFor(() => expect(send()).toBeDisabled())
    // A second Enter while the first send is in flight sends nothing more.
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onReply).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(box()).toHaveValue(''))

    rerender(
      <SessionComposer
        mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply }}
        blocked="Open in the Codex app to reply: it has this thread open"
      />,
    )
    type('Try again')
    expect(send()).toBeDisabled()
    expect(screen.getByText('Open in the Codex app to reply: it has this thread open')).toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onReply).toHaveBeenCalledTimes(1)
  })

  it('a rejected send keeps the text and shows why', async () => {
    const onReply = vi.fn(async () => {
      throw new Error('The session is busy')
    })
    render(<SessionComposer mode={{ kind: 'reply', model: null, provider: 'claude', folder: null, onReply }} />)
    type('Keep this')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('The session is busy')
    expect(box()).toHaveValue('Keep this')
  })

  it('a double click on Send sends once, and once delivered the next message can be sent', async () => {
    let release: () => void = () => {}
    const onReply = vi.fn(() => new Promise<void>((r) => (release = r)))
    render(<SessionComposer mode={{ kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply }} />)
    type('Also check the appendix')
    const send = screen.getByRole('button', { name: 'Send' })
    // A double click lands before React re-renders the disabled state.
    fireEvent.click(send)
    fireEvent.click(send)
    expect(send).toBeDisabled()
    expect(onReply).toHaveBeenCalledTimes(1)
    await act(async () => release())
    // Delivered: the text clears, and the next message can be sent.
    await waitFor(() => expect(box()).toHaveValue(''))
    type('One more thing')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(onReply).toHaveBeenCalledTimes(1)
  })

  it('shows Stop while the session works and the box is empty', () => {
    const onStop = vi.fn()
    render(<SessionComposer mode={{ kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply: vi.fn(async () => {}) }} working onStop={onStop} />)
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalled()
    // Typing turns it back into Send: a message mid-turn steers or queues.
    type('Also check the tests')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('a reply shows the fixed model and folder, with no pickers', () => {
    render(<SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work/harbor', onReply: vi.fn(async () => {}) }} />)
    expect(screen.getByText('GPT-6.2 Sol')).toBeInTheDocument()
    expect(screen.getByText('harbor')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Folder:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Permissions:/ })).not.toBeInTheDocument()
  })

  it('the folder and permission pickers set what is sent, and are remembered', async () => {
    const settings = fakeSettings()
    const mode = startMode({ settings })
    render(<SessionComposer mode={mode} />)
    // Another recent folder.
    fireEvent.click(await screen.findByRole('button', { name: 'Folder: harbor' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Folder' })).getByRole('menuitem', { name: 'notes' }))
    expect(screen.getByRole('button', { name: 'Folder: notes' })).toBeInTheDocument()
    // Then one from the native dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Folder: notes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' }))
    expect(await screen.findByRole('button', { name: 'Folder: picked' })).toBeInTheDocument()
    expect(mode.chooseFolder).toHaveBeenCalled()
    // Full access.
    const auto = screen.getByRole('button', { name: 'Permissions: Auto' })
    expect(auto).toHaveTextContent(/^$/)
    const shield = auto.querySelector('svg')?.outerHTML
    expect(shield).toBeDefined()
    fireEvent.click(auto)
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permissions' })).getByRole('menuitemradio', { name: 'Full access' }))
    const full = screen.getByRole('button', { name: 'Permissions: Full access' })
    expect(full).toHaveTextContent(/^$/)
    expect(full.querySelector('svg')).toBeInTheDocument()
    expect(full.querySelector('svg')?.outerHTML).not.toBe(shield)
    fireEvent.click(full)
    expect(screen.getByRole('menuitemradio', { name: 'Full access' })).toBeChecked()
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Permissions' }), { key: 'Escape' })

    type('Ship it')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: '/Users/me/picked', permissionProfile: 'full' })),
    )
    expect(settings.set).toHaveBeenCalledWith('composer.folder', '/Users/me/picked')
    expect(settings.set).toHaveBeenCalledWith('composer.permission', 'full')
  })

  it('starts from the remembered folder and permission', async () => {
    const mode = startMode({ settings: fakeSettings({ 'composer.folder': '/Users/me/notes', 'composer.permission': 'full' }) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: notes' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Permissions: Full access' })).toBeInTheDocument()
  })

  it('a remembered folder that no longer exists falls back to the newest recent one', async () => {
    // The recent list holds only folders that exist; the remembered one was deleted since.
    const mode = startMode({ settings: fakeSettings({ 'composer.folder': '/Users/me/deleted' }) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
  })

  it('a fresh install, with no remembered or recent folder, starts in Scratch without asking for a folder', async () => {
    const mode = startMode({ folders: vi.fn(async () => []) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: Scratch' })).toBeInTheDocument()
    expect(screen.queryByText('Choose a folder to start in')).not.toBeInTheDocument()
    type('Anything')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ folder: 'scratch', text: 'Anything' })))
  })

  it('a remembered folder that no longer exists, with no recent one, also starts in Scratch', async () => {
    const mode = startMode({ folders: vi.fn(async () => []), settings: fakeSettings({ 'composer.folder': '/Users/me/deleted' }) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: Scratch' })).toBeInTheDocument()
  })

  it('a remembered pick that fails to save goes back and says why', async () => {
    const settings = fakeSettings()
    vi.mocked(settings.set).mockRejectedValueOnce(new Error('Disk full'))
    render(<SessionComposer mode={startMode({ settings })} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Auto' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permissions' })).getByRole('menuitemradio', { name: 'Full access' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: Disk full')
    expect(screen.getByRole('button', { name: 'Permissions: Auto' })).toBeInTheDocument()
  })

  it('a remembered pick that cannot be read says so and starts from the most recent folder', async () => {
    const settings = fakeSettings({ 'composer.folder': '/Users/me/notes' })
    vi.mocked(settings.get).mockRejectedValue(new Error('locked'))
    render(<SessionComposer mode={startMode({ settings })} />)
    expect(await screen.findByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: locked$/))
  })
})

describe("SessionComposer's model picker", () => {
  const picker = () => screen.getByRole('button', { name: /^Model: / })
  const send = () => screen.getByRole('button', { name: 'Send' })
  const effortMenu = () => screen.getByRole('button', { name: /^Effort: / })
  /** Picks a level from the box's Effort dropdown. */
  const pickEffort = (label: string) => {
    fireEvent.click(effortMenu())
    fireEvent.click(screen.getByRole('menuitemradio', { name: label }))
  }
  /** A new-session box, its folder loaded, so a send starts at once. */
  async function ready(mode = startMode(), wrap: (ui: JSX.Element) => JSX.Element = (ui) => ui) {
    render(wrap(<SessionComposer mode={mode} />))
    await screen.findByRole('button', { name: 'Folder: harbor' })
    return mode
  }

  it('lists the picker order first, the rest under More, and Fast last for a model that offers it', async () => {
    await ready()
    fireEvent.click(picker())
    const fast = 'FastFaster replies, higher costOff'
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Opus 5.5', 'GPT-6.2 Sol', 'GPT-6.2 Astra', 'More', fast])
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Opus 5.5',
      'GPT-6.2 Sol',
      'GPT-6.2 Astra',
      'More',
      'Fable 5.2',
      'Sonnet 5.5',
      'Haiku 5.5',
      'GPT-6.1 Terra',
      'Gemini 4 Hydrogen',
      'Copilot default',
      fast,
    ])
  })

  it('Fast turns on in the model menu, stays open, carries to a model with fast mode, drops on one without, and goes with the start', async () => {
    const mode = await ready()
    fireEvent.click(picker())
    const fast = () => screen.getByRole('option', { name: /^Fast/ })
    expect(fast()).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(fast())
    // The menu stays open for the toggle; the trigger says the speed.
    expect(fast()).toHaveAttribute('aria-checked', 'true')
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    // A Codex model offers fast mode too: it carries over, as the effort does.
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(picker()).toHaveAccessibleName('Model: GPT-6.2 Astra · Fast')
    // Haiku has no fast mode: the row is gone and the choice drops it.
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Haiku 5.5' }))
    expect(picker()).toHaveAccessibleName('Model: Haiku 5.5')
    fireEvent.click(picker())
    expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
    // Back on Opus, Fast is off until turned on again, here from the keyboard; on, it goes with the start.
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    fireEvent.click(picker())
    expect(fast()).toHaveAttribute('aria-checked', 'false')
    const list = screen.getByRole('listbox', { name: 'Model' })
    // Fast is the last row, and ArrowDown stops at the last row, wherever More is open.
    for (let i = 0; i < 12; i++) fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(fast()).toHaveAttribute('aria-checked', 'true')
    type('Outline the deck')
    fireEvent.click(send())
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', fast: true, text: 'Outline the deck' })),
    )
  })

  it('a session starts on the model and at the effort picked for it', async () => {
    const mode = await ready()
    pickEffort('Max')
    type('Think hard about the pricing draft')
    fireEvent.click(send())
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', model: 'claude-opus-5-5', effort: 'max', fast: false })),
    )
    await waitFor(() => expect(box()).toHaveValue(''))
    // Another model on another provider: the one picked, at the effort carried over (Astra takes Max).
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    expect(effortMenu()).toHaveAccessibleName('Effort: Max')
    type('Review the pricing draft')
    fireEvent.click(send())
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'codex', model: 'gpt-6.2-astra', effort: 'max', fast: false, text: 'Review the pricing draft' })),
    )
  })

  it('a picked effort or Fast the model no longer offers after discovery goes to its default and off, shown and sent', async () => {
    const bridge = createFixtureBridge({ agents: everyAgent('installed') })
    const mode = await ready(startMode(), (ui) => <ModelsProvider bridge={bridge}>{ui}</ModelsProvider>)
    pickEffort('Max')
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    expect(effortMenu()).toHaveAccessibleName('Effort: Max')
    // Discovery now lists Opus 5.5 with fewer levels and no fast mode.
    act(() => bridge.setModels({ claude: [{ id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], current: true }] }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Opus 5.5'))
    expect(effortMenu()).toHaveAccessibleName('Effort: High')
    type('Plan the launch')
    fireEvent.click(send())
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-opus-5-5', effort: 'high', fast: false, text: 'Plan the launch' })))
  })

  it('Fast greys out on Fable 5.2 under an older Claude Code, says why, and drops when Fable is picked', async () => {
    render(
      <ClaudeVersionProvider read={async () => '2.1.319'}>
        <SessionComposer mode={startMode()} />
      </ClaudeVersionProvider>,
    )
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(picker()).toHaveAccessibleName('Model: Opus 5.5 · Fast')
    // Fast on Opus carries nowhere it cannot run: Fable on this install drops it, even when picked before the
    // version read lands.
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    await waitFor(() => expect(picker()).toHaveAccessibleName('Model: Fable 5.2'))
    fireEvent.click(picker())
    const fast = await screen.findByRole('option', { name: /^Fast.*Needs Claude Code 2\.1\.321\+$/ })
    expect(fast).toHaveAttribute('aria-disabled', 'true')
    expect(fast).toHaveAttribute('aria-description', 'This Mac has Claude Code 2.1.319. Update it to use fast mode here.')
    fireEvent.click(fast)
    expect(fast).toHaveAttribute('aria-checked', 'false')
    expect(picker()).toHaveAccessibleName('Model: Fable 5.2')
  })

  it('Fast is offered on Fable 5.2 once Claude Code is new enough', async () => {
    await ready(startMode(), (ui) => <ClaudeVersionProvider read={async () => '2.1.321'}>{ui}</ClaudeVersionProvider>)
    fireEvent.click(picker())
    fireEvent.click(screen.getByRole('option', { name: 'More' }))
    fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
    fireEvent.click(picker())
    await waitFor(() => expect(screen.getByRole('option', { name: /^Fast/ })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('option', { name: /^Fast/ }))
    expect(picker()).toHaveAccessibleName('Model: Fable 5.2 · Fast')
  })

  describe('Fable 5.2 as an older Claude Code lists it, without fast mode', () => {
    const listedWithoutFast = () =>
      setDiscovered({
        claude: [
          { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true, current: true },
          { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', current: true },
        ],
      })
    const pickFable = () => {
      fireEvent.click(picker())
      fireEvent.click(screen.getByRole('option', { name: 'More' }))
      fireEvent.click(screen.getByRole('option', { name: 'Fable 5.2' }))
      fireEvent.click(picker())
    }
    const withVersion = (v: string) => (ui: JSX.Element) => <ClaudeVersionProvider read={async () => v}>{ui}</ClaudeVersionProvider>

    it('under a Claude Code below the version it needs, the picker shows Fast greyed with that version', async () => {
      listedWithoutFast()
      await ready(startMode(), withVersion('2.1.319'))
      pickFable()
      const fast = await screen.findByRole('option', { name: /^Fast.*Needs Claude Code 2\.1\.321\+$/ })
      expect(fast).toHaveAttribute('aria-disabled', 'true')
    })

    it('under a Claude Code at that version that still lists none, the picker shows no Fast', async () => {
      listedWithoutFast()
      await ready(startMode(), withVersion('2.1.321'))
      // Once the version read has landed, Fast never shows.
      await act(async () => {})
      pickFable()
      expect(screen.getByRole('option', { name: 'Fable 5.2' })).toBeInTheDocument()
      expect(screen.queryByRole('option', { name: /^Fast/ })).toBeNull()
    })
  })

  it('Escape or Tab closes the model picker; Escape hands focus back to the button', async () => {
    await ready()
    const button = picker()
    fireEvent.click(button)
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
    expect(button).toHaveFocus()
    fireEvent.click(button)
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Tab' })
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
  })
})

describe("SessionComposer's draft", () => {
  it('a box with a draft mounts again with its unsent text; one without starts empty', () => {
    const draft = newDraft()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    type('Half a thought')
    cleanup()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    expect(box()).toHaveValue('Half a thought')
    cleanup()
    render(<SessionComposer mode={startMode()} />)
    expect(box()).toHaveValue('')
  })

  it('a sent message leaves no draft behind; a rejected one stays', async () => {
    const draft = newDraft()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Ship it')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(box()).toHaveValue(''))
    cleanup()
    render(<SessionComposer mode={startMode({ onStart: vi.fn(async () => Promise.reject(new Error('no'))) })} draft={draft} />)
    expect(box()).toHaveValue('')
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Try again')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByText('no')).toBeInTheDocument()
    cleanup()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    expect(box()).toHaveValue('Try again')
  })
})

describe('SessionComposer for a new session under a card', () => {
  const defaults = (over: Partial<ChildDefaults> = {}): ChildDefaults => ({
    parent: { type: 'run', id: 'top' },
    provider: 'codex',
    model: 'gpt-6.2-astra',
    fast: false,
    effort: null,
    folder: '/Users/me/work/parent-app',
    extraFolders: [],
    forkBlocked: { claude: null, codex: "Orbit cannot read this session's record to fork it", gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT },
    live: false,
    ...over,
  })
  const childMode = (d = defaults(), over: Partial<Extract<ComposerMode, { kind: 'start' }>> = {}) => {
    const onCancel = vi.fn()
    return { onCancel, mode: startMode({ child: { defaults: d, onCancel }, settings: fakeSettings({ 'composer.folder': '/Users/me/notes' }), ...over }) }
  }
  const forkChoice = () => screen.getByRole('radio', { name: 'Fork' })
  const freshChoice = () => screen.getByRole('radio', { name: 'Fresh' })

  it('starts a fresh Copilot child in its parent folder without inheriting extra folders', async () => {
    const { mode } = childMode(defaults({ provider: 'copilot', model: 'copilot-default', extraFolders: ['/Users/me/notes'] }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    expect(screen.getByRole('button', { name: 'Model: Copilot default' })).toBeInTheDocument()
    expect(forkChoice()).toBeDisabled()
    expect(freshChoice()).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('list', { name: 'Extra folders' })).not.toBeInTheDocument()
    type('Review the changed files')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith({
      provider: 'copilot', model: 'copilot-default', effort: null, fast: false,
      folder: '/Users/me/work/parent-app', permissionProfile: 'auto', text: 'Review the changed files',
      parent: { ref: { type: 'run', id: 'top' }, fork: false },
    }))
  })

  it('a child of a fast session starts fast on its model', async () => {
    const mode = startMode({ child: { defaults: defaults({ provider: 'claude', model: 'claude-opus-5-5', fast: true }), onCancel: vi.fn() } })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Model: Opus 5.5 · Fast' })).toBeInTheDocument()
  })

  it('a child starts at its top session’s effort', async () => {
    const mode = startMode({ child: { defaults: defaults({ provider: 'claude', model: 'claude-opus-5-5', effort: 'max' }), onCancel: vi.fn() } })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Model: Opus 5.5' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Effort: Max' })).toBeInTheDocument()
  })

  it("a top session on a model its CLI no longer lists starts the child on the provider's available default, never the retired model", async () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true, current: true },
        { id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', current: true },
        { id: 'gpt-6-sol', provider: 'codex', label: 'GPT-6 Sol', current: false, retired: true },
      ],
    })
    const { mode } = childMode(defaults({ model: 'gpt-6-sol', effort: 'high' }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    const picker = screen.getByRole('button', { name: /^Model: / })
    expect(picker).toHaveAccessibleName('Model: GPT-6.2 Sol')
    expect(screen.getByRole('button', { name: 'Effort: High' })).toBeInTheDocument()
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('option', { name: /^More/ }))
    expect(screen.queryByRole('option', { name: 'GPT-6 Sol' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Model' }), { key: 'Escape' })
    type('Review the pricing draft')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false, text: 'Review the pricing draft' })),
    )
  })

  it('starts on the top session’s model and folder, fresh, and sends with the parent', async () => {
    const { mode } = childMode()
    render(<SessionComposer mode={mode} />)
    expect(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' })).toBeInTheDocument()
    // The parent's folder wins over the remembered one, and is not saved as the board's folder.
    expect(await screen.findByRole('button', { name: 'Folder: parent-app' })).toBeInTheDocument()
    expect(freshChoice()).toHaveAttribute('aria-checked', 'true')
    type('Fix the login bug')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith({
        provider: 'codex',
        model: 'gpt-6.2-astra',
        // A parent that named none (an older Codex run): the child names Codex's default.
        effort: 'high',
        fast: false,
        folder: '/Users/me/work/parent-app',
        permissionProfile: 'auto',
        text: 'Fix the login bug',
        parent: { ref: { type: 'run', id: 'top' }, fork: false },
      }),
    )
    expect(mode.settings.set).not.toHaveBeenCalledWith('composer.folder', expect.anything())
  })

  it('Fork is off with its reason for a provider that cannot fork, and on for one that can', async () => {
    const { mode } = childMode()
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    expect(forkChoice()).toBeDisabled()
    expect(screen.getByText("Orbit cannot read this session's record to fork it")).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(forkChoice()).toBeEnabled()
    expect(screen.queryByText("Orbit cannot read this session's record to fork it")).not.toBeInTheDocument()
    fireEvent.click(forkChoice())
    type('Try the other approach')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude', parent: { ref: { type: 'run', id: 'top' }, fork: true } })),
    )
  })

  it('a fork across providers from a working parent says its context is as of the last finished turn', async () => {
    const { mode } = childMode(defaults({ live: true }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(screen.queryByText(FORK_CONTEXT_AS_OF)).not.toBeInTheDocument()
    fireEvent.click(forkChoice())
    expect(screen.getByText(FORK_CONTEXT_AS_OF)).toBeInTheDocument()
    fireEvent.click(freshChoice())
    expect(screen.queryByText(FORK_CONTEXT_AS_OF)).not.toBeInTheDocument()
  })

  it("a fork from OpenRouter to its engine's own model carries context, as across providers, saying so for a working parent", async () => {
    // What childDefaults gives a working Codex parent: its own provider blocked mid-turn (a native fork's block).
    const forkBlocked = { claude: null, codex: FORK_MID_TURN, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT }
    const { mode } = childMode(defaults({ live: true, provider: 'codex', model: 'openrouter/auto-code', forkBlocked }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    // On the parent's own route the fork is native: off while the turn runs.
    expect(screen.getByText(FORK_MID_TURN)).toBeInTheDocument()
    expect(forkChoice()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    // Off it, the fork carries the parent's context, so the running turn does not stop it.
    expect(screen.queryByText(FORK_MID_TURN)).not.toBeInTheDocument()
    fireEvent.click(forkChoice())
    expect(screen.getByText(FORK_CONTEXT_AS_OF)).toBeInTheDocument()
  })

  it('a native fork from a working parent is off, so it never shows the context note', async () => {
    const { mode } = childMode(defaults({ live: true, forkBlocked: { claude: null, codex: "Fork once this session's turn ends", gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT } }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    expect(screen.getByText("Fork once this session's turn ends")).toBeInTheDocument()
    expect(screen.queryByText(FORK_CONTEXT_AS_OF)).not.toBeInTheDocument()
  })

  it('switching to a provider that cannot fork falls back to Fresh', async () => {
    const { mode } = childMode(defaults({ provider: 'claude', model: 'claude-opus-5-5' }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    fireEvent.click(forkChoice())
    expect(forkChoice()).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Model: Opus 5.5' }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    expect(freshChoice()).toHaveAttribute('aria-checked', 'true')
    expect(forkChoice()).toBeDisabled()
    // Back on Claude, Fork is offered again but not chosen.
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Sol' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    expect(forkChoice()).toBeEnabled()
    expect(freshChoice()).toHaveAttribute('aria-checked', 'true')
  })

  it('a top session with no folder starts from the most recent one, never the remembered one; Cancel goes back', async () => {
    const { mode, onCancel } = childMode(defaults({ folder: null }))
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: harbor' })).toBeInTheDocument()
    expect(mode.settings.get).not.toHaveBeenCalledWith('composer.folder')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
  })
})

describe("SessionComposer's / menu", () => {
  const COMMANDS: SlashCommand[] = [
    { name: 'simplify', description: 'Review changed code for reuse and simplification', source: 'claude' },
    { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
  ]
  const list = (commands = COMMANDS, heldElsewhere = false) => vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands, heldElsewhere }))
  const commandMenu = () => screen.findByRole('listbox', { name: 'Commands' })
  const SESSION = { type: 'run', id: 'r1' } as const
  const reply = (onReply = vi.fn(async () => {})) =>
    ({ kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply, session: SESSION }) as const

  it('displays reported Copilot credits in a reply without pricing them in dollars', () => {
    const own = { usd: 0, unpriced: [], partial: false, copilot: { credits: 3 } }
    render(<SessionComposer mode={{ ...reply(), provider: 'copilot', model: 'copilot-default', cost: { own } }} />)
    expect(screen.getByText('3 credits')).toBeInTheDocument()
  })

  it('completes a Copilot skill against the current session and sends its native command', async () => {
    const fetch = list([{ name: 'release-check', description: 'Review release notes', source: 'copilot' }])
    const onReply = vi.fn(async () => {})
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={{ ...reply(onReply), provider: 'copilot', model: 'copilot-default' }} />
      </CommandList.Provider>,
    )
    type('/release')
    expect(within(await commandMenu()).getByRole('option')).toHaveTextContent('/release-checkReview release notesCopilot')
    expect(fetch).toHaveBeenCalledWith({ session: SESSION })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/release-check ')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/release-check', [], 'release-check'))
  })

  it("lists the picked provider's commands in the picked folder, and /model opens the model picker", async () => {
    const fetch = list()
    const mode = startMode()
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={mode} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(fetch).toHaveBeenCalledWith({ provider: 'claude', folder: '/Users/me/work/harbor' })
    // Orbit's own first.
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^\/modelPick the modelOrbit$/),
      expect.stringContaining('/simplify'),
      expect.stringContaining('/compact'),
    ])
    type('/mo')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('listbox', { name: 'Model' })).toHaveFocus()
    expect(box()).toHaveValue('')
    expect(mode.onStart).not.toHaveBeenCalled()
  })

  it('/model sent as a message opens the picker instead of starting a session', async () => {
    const mode = startMode()
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={mode} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('/')
    await commandMenu()
    type('/model opus')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('listbox', { name: 'Model' })).toBeInTheDocument()
    expect(mode.onStart).not.toHaveBeenCalled()
  })

  it("lists the commands of the provider picked, following the picker", async () => {
    const fetch = list()
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={startMode()} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    type('/')
    await commandMenu()
    expect(fetch).toHaveBeenCalledWith({ provider: 'codex', folder: '/Users/me/work/harbor' })
    expect(fetch).not.toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude' }))
  })

  it("replying, a provider's own /model is completed and sent as text naming its command, never Orbit's picker", async () => {
    const onReply = vi.fn(async () => {})
    render(
      <CommandList.Provider value={list([{ name: 'model', description: 'Set the model', source: 'builtin', firstWord: true }])}>
        <SessionComposer mode={reply(onReply)} />
      </CommandList.Provider>,
    )
    type('/mo')
    expect(within(await commandMenu()).getByRole('option')).toHaveTextContent('/modelSet the modelBuilt-in')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/model ')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/model', [], 'model'))
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
  })

  it('/model is absent in reply mode', async () => {
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={reply()} />
      </CommandList.Provider>,
    )
    type('/m')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(options.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining('/model'))
    expect(screen.queryByRole('button', { name: /^Model: / })).not.toBeInTheDocument()
  })

  it('/clear calls onClear and clears the box', async () => {
    const onClear = vi.fn()
    const onReply = vi.fn(async () => {})
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={{ ...reply(onReply), onClear }} />
      </CommandList.Provider>,
    )
    type('/cl')
    const option = within(await commandMenu()).getByRole('option')
    expect(option).toHaveTextContent('/clearStart a fresh session in this cardOrbit')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(box()).toHaveValue('')
    // Sent as a message too, its arguments ignored, as in Claude Code.
    type('/clear and start over')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onClear).toHaveBeenCalledTimes(2)
    expect(box()).toHaveValue('')
    expect(onReply).not.toHaveBeenCalled()
  })

  it('reply mode with onClear and an empty list nobody else holds offers /clear, which runs (C8)', async () => {
    const onClear = vi.fn()
    const onReply = vi.fn(async () => {})
    const fetch = list([])
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={{ ...reply(onReply), onClear }} />
      </CommandList.Provider>,
    )
    type('/')
    expect(within(await commandMenu()).getByRole('option')).toHaveTextContent('/clear')
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(onReply).not.toHaveBeenCalled()
  })

  it('reply mode on a session another app holds shows no menu, and /clear goes as text (C8)', async () => {
    const onClear = vi.fn()
    const onReply = vi.fn(async () => {})
    const fetch = list([], true)
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={{ ...reply(onReply), onClear }} />
      </CommandList.Provider>,
    )
    type('/')
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/clear', []))
    expect(onClear).not.toHaveBeenCalled()
  })

  it('a child forked across providers has no menu: its first message is never read as a command (A4)', async () => {
    const d = { parent: { type: 'run', id: 'top' }, provider: 'codex', model: 'gpt-6.2-astra', fast: false, effort: null, folder: '/Users/me/work/parent-app', extraFolders: [] as string[], forkBlocked: { claude: null, codex: 'no', gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT }, live: false } as const
    const fetch = list()
    const mode = startMode({ child: { defaults: { ...d, forkBlocked: { ...d.forkBlocked } }, onCancel: vi.fn() } })
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={mode} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT-6.2 Astra' }))
    fireEvent.click(screen.getByRole('option', { name: 'Opus 5.5' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Fork' }))
    type('/')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    // Fresh again: the menu is back.
    fireEvent.click(screen.getByRole('radio', { name: 'Fresh' }))
    type('/s')
    expect(await commandMenu()).toBeInTheDocument()
  })

  it('/clear does not run while replying is blocked', async () => {
    const onClear = vi.fn()
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={{ ...reply(), onClear }} blocked="Claude holds this session" />
      </CommandList.Provider>,
    )
    type('/')
    await commandMenu()
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(onClear).not.toHaveBeenCalled()
  })

  it('/clear is not offered without onClear, nor in start mode', async () => {
    const onReply = vi.fn(async () => {})
    const { unmount } = render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={reply(onReply)} />
      </CommandList.Provider>,
    )
    type('/clear')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/clear', []))
    unmount()
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={startMode()} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(options.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining('/clear'))
  })

  it('without a folder there is no target, so no menu', async () => {
    // Only a new session under a card can lack one: its top session names none and nothing is recent.
    const d = { parent: { type: 'run', id: 'top' }, provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: null, folder: null, extraFolders: [] as string[], forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT }, live: false } as const
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={startMode({ folders: vi.fn(async () => []), child: { defaults: { ...d, forkBlocked: { ...d.forkBlocked } }, onCancel: vi.fn() } })} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: Choose folder' })
    type('/')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
  })
})

describe("/goal is the agent's own command, never Orbit's", () => {
  /** A CLI's built-in, as main lists one: labeled where it comes from, and run only as a message's first word. */
  const builtin = (name: string, description: string): SlashCommand => ({ name, description, source: 'builtin', firstWord: true })
  const CLAUDE_COMMANDS: SlashCommand[] = [
    builtin('goal', 'Set a goal Claude works toward'),
    { name: 'simplify', description: 'Review changed code for reuse and simplification', source: 'claude' },
  ]
  const listing = (commands: SlashCommand[]) => vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands, heldElsewhere: false }))
  const commandMenu = () => screen.findByRole('listbox', { name: 'Commands' })
  const rows = () => within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').map((o) => o.textContent)
  const SESSION = { type: 'run', id: 'r1' } as const
  const claudeReply = (onReply: (text: string, images: unknown[], command?: string) => Promise<void>) =>
    ({ kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply, session: SESSION }) as const

  it('Orbit has no goal command of its own', () => {
    expect(Object.values(ORBIT_COMMANDS).map((c) => c.name)).not.toContain('goal')
  })

  it("in a Claude session's thread, the menu offers Claude's /goal as a built-in, and the message goes to Claude unchanged", async () => {
    const onReply = vi.fn(async () => {})
    // Orbit's own /clear is on offer here, so Orbit's commands are merged into this menu: /goal is still not one of them.
    const onClear = vi.fn()
    const fetch = listing(CLAUDE_COMMANDS)
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={{ ...claudeReply(onReply), onClear }} />
      </CommandList.Provider>,
    )
    type('/goal')
    await commandMenu()
    expect(fetch).toHaveBeenCalledWith({ session: SESSION })
    expect(rows()).toEqual(['/goalSet a goal Claude works towardBuilt-in'])
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/goal ')
    type('/goal ship the release')
    fireEvent.keyDown(box(), { key: 'Enter' })
    // Completed from the menu: named as the agent's own goal command, the text exactly as typed.
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/goal ship the release', [], 'goal'))
    expect(onReply).toHaveBeenCalledTimes(1)
    expect(onClear).not.toHaveBeenCalled()
    await waitFor(() => expect(box()).toHaveValue(''))
  })

  it('typed without the menu, /goal goes to the agent as the plain message it is, naming no command', async () => {
    const onReply = vi.fn(async () => {})
    const onClear = vi.fn()
    render(
      <CommandList.Provider value={listing(CLAUDE_COMMANDS)}>
        <SessionComposer mode={{ ...claudeReply(onReply), onClear }} />
      </CommandList.Provider>,
    )
    type('/goal ship the release')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/goal ship the release', []))
    expect(onReply).toHaveBeenCalledTimes(1)
    expect(onClear).not.toHaveBeenCalled()
  })

  it("on Home, a new Codex session lists Codex's /goal as a built-in and starts with the message unchanged", async () => {
    const fetch = listing(CODEX_COMMANDS.map((c) => builtin(c.name, c.description)))
    const mode = startMode()
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={mode} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    type('/goal')
    await commandMenu()
    expect(fetch).toHaveBeenCalledWith({ provider: 'codex', folder: '/Users/me/work/harbor' })
    const description = CODEX_COMMANDS.find((c) => c.name === 'goal')!.description
    expect(rows()).toEqual([`/goal${description}Built-in`])
    fireEvent.keyDown(box(), { key: 'Enter' })
    type('/goal ship the release')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', model: 'gpt-6.2-sol', text: '/goal ship the release', command: 'goal' })),
    )
    expect(mode.onStart).toHaveBeenCalledTimes(1)
    // Orbit's /model, the only command it runs on Home, was not taken for it: no picker opened.
    expect(screen.queryByRole('listbox', { name: 'Model' })).not.toBeInTheDocument()
  })
})

describe("SessionComposer's extra folders", () => {
  function expectFileMenu() {
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Attach files' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Paste last screenshot' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add folder' })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Add' }), { key: 'Escape' })
  }

  /** The `+` menu's folder rows: open the menu, then Add folder. */
  const openFolderRows = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Add' })).getByRole('menuitem', { name: 'Add folder' }))
    return screen.getByRole('menu', { name: 'Add folder' })
  }
  /** Adds a recent folder from the `+` menu, and waits until the add settles (the box's controls are off while it runs). */
  const addRecent = async (name: string) => {
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled())
  }
  const chips = () => {
    const list = screen.queryByRole('list', { name: 'Extra folders' })
    return list ? within(list).queryAllByRole('listitem') : []
  }
  const chip = (name: string) => chips().find((c) => c.textContent === name)
  const reply = (over: Partial<Extract<ComposerMode, { kind: 'reply' }>> = {}): Extract<ComposerMode, { kind: 'reply' }> => ({
    kind: 'reply',
    model: 'claude-opus-5-5',
    provider: 'claude',
    folder: '~/work/harbor',
    onReply: vi.fn(async () => {}),
    extraFolders: [],
    editFolders: edit(),
    ...over,
  })
  /** A reply's folder edits: main saves the list as given; the recent folders and the dialog's pick as Chad has them. */
  const edit = (over: Partial<NonNullable<Extract<ComposerMode, { kind: 'reply' }>['editFolders']>> = {}) => ({
    runFolder: '/Users/me/work/harbor',
    save: vi.fn(async (folders: string[]) => folders),
    recent: vi.fn(async () => ['/Users/me/work/harbor', '/Users/me/notes', '/Users/me/site']),
    choose: vi.fn(async (): Promise<string | null> => '/Users/me/picked'),
    ...over,
  })
  /** Main's check of which extra folders are gone, finding `gone` gone among those asked about. */
  const goneCheck = (...gone: string[]) => vi.fn(async (folders: string[]) => folders.filter((f) => gone.includes(f)))

  it('the + button opens a menu with Attach files and Add folder; Add folder lists the recent folders and Choose folder', async () => {
    render(<SessionComposer mode={startMode()} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(within(screen.getByRole('menu', { name: 'Add' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['Attach files', 'Add folder', 'Paste last screenshot'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    const rows = screen.getByRole('menu', { name: 'Add folder' })
    // The main folder is not offered: it is already the session's.
    expect(within(rows).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['notes', 'Choose folder…'])
  })

  it('a picked folder shows as a chip named by its folder, titled with its path; its remove drops it', async () => {
    render(<SessionComposer mode={startMode()} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    expect(chips().map((c) => c.textContent)).toEqual(['notes'])
    expect(chip('notes')).toHaveAttribute('title', '/Users/me/notes')
    fireEvent.click(within(chip('notes')!).getByRole('button', { name: 'Remove folder notes' }))
    await waitFor(() => expect(chips()).toEqual([]))
  })

  it('a start sends the extra folders, chosen in the dialog or from the recent ones, and the @ menu lists their files', async () => {
    const files = vi.fn(async (_target: CommandTarget) => ({ files: [], truncated: false }))
    const mode = startMode()
    render(
      <FileList.Provider value={files}>
        <SessionComposer mode={mode} />
      </FileList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(chips().map((c) => c.textContent)).toEqual(['notes', 'picked']))
    type('@')
    await waitFor(() =>
      expect(files).toHaveBeenCalledWith({ provider: 'claude', folder: '/Users/me/work/harbor' }, ['/Users/me/notes', '/Users/me/picked']),
    )
    type('Compare the two')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(mode.onStart).toHaveBeenCalledWith(
        expect.objectContaining({ folder: '/Users/me/work/harbor', extraFolders: ['/Users/me/notes', '/Users/me/picked'], text: 'Compare the two' }),
      ),
    )
  })

  it('a start with no extra folders sends none', async () => {
    const mode = startMode()
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    type('Plain start')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalled())
    expect(mode.onStart).toHaveBeenCalledWith(expect.not.objectContaining({ extraFolders: expect.anything() }))
  })

  it("ignores a duplicate; the main folder is main's to refuse, at the start, and the text stays", async () => {
    const chooseFolder = vi.fn<() => Promise<string | null>>(async () => '/Users/me/notes')
    // Main's validator, as the start's refusal reaches the box.
    const onStart = vi.fn(async (input: NewSession) => {
      if (input.extraFolders?.includes(input.folder)) {
        throw new Error("Error invoking remote method 'orbit:sessions:start': Error: Extra folder ~/work/harbor overlaps the main folder, which the session already has")
      }
    })
    render(<SessionComposer mode={startMode({ chooseFolder, onStart })} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    // The same folder again, from the dialog: no second chip, nothing to say.
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(chooseFolder).toHaveBeenCalledTimes(1))
    expect(chips().map((c) => c.textContent)).toEqual(['notes'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // The main folder, from the dialog: the box holds it (the rows never offer it); main refuses it when the session starts.
    chooseFolder.mockResolvedValueOnce('/Users/me/work/harbor')
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(chips().map((c) => c.textContent)).toEqual(['notes', 'harbor']))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    type('Read both')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra folder ~/work/harbor overlaps the main folder, which the session already has')
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(box()).toHaveValue('Read both')
    expect(chips().map((c) => c.textContent)).toEqual(['notes', 'harbor'])
  })

  it("the board's extra folders outlive its box, as its text does, and go with the start, which clears them", async () => {
    const draft = newDraft()
    const mode = startMode()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    type('Later')
    // A card opened: the board's box unmounts, and mounts again on the way back.
    cleanup()
    render(<SessionComposer mode={mode} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    expect(chips().map((c) => c.textContent)).toEqual(['notes'])
    expect(box()).toHaveValue('Later')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(mode.onStart).toHaveBeenCalledWith(expect.objectContaining({ extraFolders: ['/Users/me/notes'], text: 'Later' })))
    await waitFor(() => expect(chips()).toEqual([]))
    cleanup()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    expect(chips()).toEqual([])
  })

  it("a box's draft holds a pick of extra folders only while it differs from the box's own: one added and taken out again leaves nothing", async () => {
    const draft = newDraft()
    render(<SessionComposer mode={startMode()} draft={draft} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    expect(draft.extraFolders).toEqual(['/Users/me/notes'])
    fireEvent.click(within(chip('notes')!).getByRole('button', { name: 'Remove folder notes' }))
    await waitFor(() => expect(chips()).toEqual([]))
    expect(draft.extraFolders).toBeNull()
    cleanup()
    // A child's box: taking out its top session's folder is a pick; putting it back is none.
    const child = newDraft()
    const defaults: ChildDefaults = {
      parent: { type: 'run', id: 'top' },
      provider: 'claude',
      model: 'claude-opus-5-5',
      fast: false,
      effort: null,
      folder: '/Users/me/work/harbor',
      extraFolders: ['/Users/me/notes'],
      forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT },
      live: false,
    }
    render(<SessionComposer mode={startMode({ child: { defaults, onCancel: vi.fn() } })} draft={child} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    fireEvent.click(within(chip('notes')!).getByRole('button', { name: 'Remove folder notes' }))
    await waitFor(() => expect(chips()).toEqual([]))
    expect(child.extraFolders).toEqual([])
    await addRecent('notes')
    expect(chips().map((c) => c.textContent)).toEqual(['notes'])
    expect(child.extraFolders).toBeNull()
  })

  it('on the dot the chips hide and + attaches files; it starts with no extra folders, which come back on switching away', async () => {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude' }, agents: everyAgent('installed'), dot: DOT_PREVIEWS.ready })
    const onStart = vi.fn(async () => {})
    const mode = startMode({ onStart, settings: bridge.settings })
    render(
      <AgentsProvider bridge={bridge}>
        <DotProvider bridge={bridge}>
          <SessionComposer mode={mode} />
        </DotProvider>
      </AgentsProvider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    const pick = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
      fireEvent.click(await screen.findByRole('option', { name }))
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName(`Model: ${name}`))
    }
    const dot = dotDisplayName(DOT_PREVIEWS.ready!)
    await pick(dot)
    expect(chips()).toEqual([])
    expectFileMenu()
    await pick('Opus 5.5')
    expect(chips().map((c) => c.textContent)).toEqual(['notes'])
    await pick(dot)
    type('Plan my week')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ provider: 'dot', text: 'Plan my week' })))
    expect(onStart).toHaveBeenCalledWith(expect.not.objectContaining({ extraFolders: expect.anything() }))
  })

  it('keeps the text when a send is refused for a gone folder, and the chip main finds gone shows missing', async () => {
    const mode = startMode({
      onStart: vi.fn(async () => {
        throw new Error(`Error invoking remote method 'orbit:sessions:start': Error: ${extraFolderGone('~/notes')}`)
      }),
    })
    const check = goneCheck('/Users/me/notes')
    render(
      <GoneFolders.Provider value={check}>
        <SessionComposer mode={mode} />
      </GoneFolders.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: harbor' })
    await addRecent('notes')
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(chips()).toHaveLength(2))
    type('Read both')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra folder ~/notes is gone: remove it to send')
    expect(box()).toHaveValue('Read both')
    await waitFor(() => expect(chip('notes')).toHaveAttribute('data-missing', 'true'))
    expect(chip('picked')).not.toHaveAttribute('data-missing')
    // Main was asked about every extra folder, once the start failed.
    expect(check).toHaveBeenCalledWith(['/Users/me/notes', '/Users/me/picked'])
    // Removing it clears the refusal.
    fireEvent.click(within(chip('notes')!).getByRole('button', { name: 'Remove folder notes' }))
    expect(chips().map((c) => c.textContent)).toEqual(['picked'])
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('a child under a card starts with the top session’s extra folders', async () => {
    const onStart = vi.fn(async () => {})
    const defaults: ChildDefaults = {
      parent: { type: 'run', id: 'top' },
      provider: 'claude',
      model: 'claude-opus-5-5',
      fast: false,
      effort: null,
      folder: '/Users/me/work/harbor',
      extraFolders: ['/Users/me/site'],
      forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT },
      live: false,
    }
    render(<SessionComposer mode={startMode({ onStart, child: { defaults, onCancel: vi.fn() } })} />)
    await screen.findByRole('button', { name: 'Folder: harbor' })
    expect(chips().map((c) => c.textContent)).toEqual(['site'])
    type('Carry on')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() =>
      expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ extraFolders: ['/Users/me/site'], parent: { ref: defaults.parent, fork: false } })),
    )
  })

  it('a Fork, into the same provider or another, starts with the extra folders the box shows', async () => {
    const defaults: ChildDefaults = {
      parent: { type: 'run', id: 'top' },
      provider: 'claude',
      model: 'claude-opus-5-5',
      fast: false,
      effort: null,
      folder: '/Users/me/work/harbor',
      extraFolders: ['/Users/me/site'],
      forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT },
      live: false,
    }
    for (const model of [null, 'GPT-6.2 Astra']) {
      const onStart = vi.fn(async () => {})
      render(<SessionComposer mode={startMode({ onStart, child: { defaults, onCancel: vi.fn() } })} />)
      await screen.findByRole('button', { name: 'Folder: harbor' })
      if (model) {
        fireEvent.click(screen.getByRole('button', { name: 'Model: Opus 5.5' }))
        fireEvent.click(screen.getByRole('option', { name: model }))
      }
      fireEvent.click(screen.getByRole('radio', { name: 'Fork' }))
      expect(chips().map((c) => c.textContent)).toEqual(['site'])
      type('Try the other approach')
      fireEvent.keyDown(box(), { key: 'Enter' })
      await waitFor(() =>
        expect(onStart).toHaveBeenCalledWith(
          expect.objectContaining({ provider: model ? 'codex' : 'claude', extraFolders: ['/Users/me/site'], parent: { ref: defaults.parent, fork: true } }),
        ),
      )
      cleanup()
    }
  })

  it('replying, the chips are the session’s; adding saves the new list and the chips show the list saved', async () => {
    // Main saves the folder as its real path.
    const onSetExtraFolders = vi.fn(async (folders: string[]) => folders.map((f) => (f === '/Users/me/notes' ? '/Volumes/me/notes' : f)))
    render(<SessionComposer mode={reply({ extraFolders: ['/Users/me/site'], editFolders: edit({ save: onSetExtraFolders }) })} />)
    expect(chips().map((c) => c.textContent)).toEqual(['site'])
    // Neither the session's folder nor a folder it already has is offered.
    await waitFor(async () => {
      const rows = await openFolderRows()
      expect(within(rows).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['notes', 'Choose folder…'])
    })
    fireEvent.click(screen.getByRole('menuitem', { name: 'notes' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenCalledWith(['/Users/me/site', '/Users/me/notes']))
    await waitFor(() => expect(chip('notes')).toHaveAttribute('title', '/Volumes/me/notes'))
    fireEvent.click(within(chip('site')!).getByRole('button', { name: 'Remove folder site' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenLastCalledWith(['/Volumes/me/notes']))
    await waitFor(() => expect(chips().map((c) => c.textContent)).toEqual(['notes']))
  })

  it('replying, the recent folders are read when the + menu first opens, once; an outside session Orbit starts running offers them then', async () => {
    // Whether a read came before the menu first opened, however late after the mount it came.
    let opened = false
    let readUnopened = false
    const folders = vi.fn(async () => {
      readUnopened ||= !opened
      return ['/Users/me/work/harbor', '/Users/me/notes']
    })
    const editFolders = edit({ recent: folders })
    const { rerender } = render(<SessionComposer mode={reply({ editFolders: undefined })} />)
    expectFileMenu()
    rerender(<SessionComposer mode={reply({ editFolders })} />)
    // Nothing is read until Chad looks for a folder.
    await act(async () => undefined)
    expect(folders).not.toHaveBeenCalled()
    opened = true
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(folders).toHaveBeenCalledTimes(1))
    expect(readUnopened).toBe(false)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add folder' }))
    const rows = screen.getByRole('menu', { name: 'Add folder' })
    await waitFor(() => expect(within(rows).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['notes', 'Choose folder…']))
    rerender(<SessionComposer mode={reply({ editFolders, extraFolders: ['/Users/me/site'] })} />)
    // Closed and opened again, down to its folder rows: they show the list read the first time, not read again.
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add folder' }))
    await waitFor(() =>
      expect(within(screen.getByRole('menu', { name: 'Add folder' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['notes', 'Choose folder…']),
    )
    expect(folders).toHaveBeenCalledTimes(1)
  })

  it('replying, a refused folder shows as the error line and adds no chip', async () => {
    const onSetExtraFolders = vi.fn(async (): Promise<string[]> => {
      throw new Error("Error invoking remote method 'orbit:sessions:setExtraFolders': Error: Extra folder ~/.ssh is a protected folder")
    })
    render(<SessionComposer mode={reply({ editFolders: edit({ save: onSetExtraFolders, choose: vi.fn(async () => '/Users/me/.ssh') }) })} />)
    fireEvent.click(within(await openFolderRows()).getByRole('menuitem', { name: 'Choose folder…' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra folder ~/.ssh is a protected folder')
    expect(chips()).toEqual([])
  })

  it('replying, a change refused while the session is held elsewhere shows why and keeps the chips as they were', async () => {
    const onSetExtraFolders = vi.fn(async (): Promise<string[]> => {
      throw new Error("Error invoking remote method 'orbit:sessions:setExtraFolders': Error: This session is open in Orbit's terminal: close the terminal to change its folders")
    })
    render(<SessionComposer mode={reply({ extraFolders: ['/Users/me/site'], editFolders: edit({ save: onSetExtraFolders }) })} />)
    fireEvent.click(within(chip('site')!).getByRole('button', { name: 'Remove folder site' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("This session is open in Orbit's terminal: close the terminal to change its folders")
    expect(chips().map((c) => c.textContent)).toEqual(['site'])
    // The recent folders are read as the menu opens, and fill its rows in.
    fireEvent.click(await within(await openFolderRows()).findByRole('menuitem', { name: 'notes' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenCalledTimes(2))
    expect(chips().map((c) => c.textContent)).toEqual(['site'])
  })

  it('eight chips sit with the controls that wrap, never in the right end with Send; a long name is cut, its path the title', () => {
    const long = '/Users/me/work/a-folder-whose-name-runs-on-far-past-any-chip-width'
    const extras = [long, ...Array.from({ length: 7 }, (_, i) => `/Users/me/f${i}`)]
    render(<SessionComposer mode={reply({ extraFolders: extras })} />)
    expect(chips()).toHaveLength(8)
    const list = screen.getByRole('list', { name: 'Extra folders' })
    const right = screen.getByRole('button', { name: 'Send' }).parentElement!
    expect(right).not.toContainElement(list)
    // The chips follow the + button in the controls, which is where they wrap.
    expect(list.parentElement).toContainElement(screen.getByRole('button', { name: 'Add' }))
    const longChip = chip('a-folder-whose-name-runs-on-far-past-any-chip-width')!
    expect(longChip).toHaveAttribute('title', long)
    expect(longChip.querySelector('[class*="chipName"]')).toHaveTextContent('a-folder-whose-name-runs-on-far-past-any-chip-width')
  })

  it('replying, a send refused for a gone folder keeps the text and marks its chip missing', async () => {
    const onReply = vi.fn(async () => {
      throw new Error(extraFolderGone('~/site'))
    })
    const check = goneCheck('/Users/me/site')
    render(
      <GoneFolders.Provider value={check}>
        <SessionComposer mode={reply({ extraFolders: ['/Users/me/site', '/Users/me/other/site-docs'], onReply })} />
      </GoneFolders.Provider>,
    )
    // Nothing failed yet: main is not asked.
    expect(check).not.toHaveBeenCalled()
    type('Go on')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra folder ~/site is gone: remove it to send')
    expect(box()).toHaveValue('Go on')
    await waitFor(() => expect(chip('site')).toHaveAttribute('data-missing', 'true'))
    expect(chip('site-docs')).not.toHaveAttribute('data-missing')
  })

  it('replying, only the folders main finds gone are marked, never a namesake on another disk', async () => {
    const onReply = vi.fn(async () => {
      throw new Error(extraFolderGone('~/notes'))
    })
    render(
      <GoneFolders.Provider value={goneCheck('/Users/me/notes')}>
        <SessionComposer mode={reply({ extraFolders: ['/Volumes/disk/notes', '/Users/me/notes'], onReply })} />
      </GoneFolders.Provider>,
    )
    type('Go on')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByRole('alert')
    const marks = () =>
      within(screen.getByRole('list', { name: 'Extra folders' }))
        .getAllByRole('listitem')
        .map((c) => [c.getAttribute('title'), c.getAttribute('data-missing')])
    await waitFor(() =>
      expect(marks()).toEqual([
        ['/Volumes/disk/notes', null],
        ['/Users/me/notes is gone', 'true'],
      ]),
    )
  })

  it('a failed check of which folders are gone is logged and marks none', async () => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onReply = vi.fn(async () => {
      throw new Error(extraFolderGone('~/notes'))
    })
    render(
      <GoneFolders.Provider value={vi.fn(async () => Promise.reject(new Error('main is busy')))}>
        <SessionComposer mode={reply({ extraFolders: ['/Users/me/notes'], onReply })} />
      </GoneFolders.Provider>,
    )
    type('Go on')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByRole('alert')
    await waitFor(() => expect(logged).toHaveBeenCalledWith('[orbit] could not check which extra folders are gone: main is busy'))
    expect(chip('notes')).not.toHaveAttribute('data-missing')
    logged.mockRestore()
  })

  it('the dot, and a session Orbit cannot set folders on, offer no Add folder: + attaches files', () => {
    const { unmount } = render(<SessionComposer mode={reply({ provider: 'dot', model: null, folder: null })} />)
    expectFileMenu()
    unmount()
    render(<SessionComposer mode={reply({ editFolders: undefined })} />)
    expectFileMenu()
  })
})

describe('SessionComposer in tell mode (Tasks)', () => {
  type TellMode = Extract<ComposerMode, { kind: 'tell' }>
  // Tell Tasks' box is named for itself: the new-session box shares the screen with it.
  const box = () => screen.getByRole('combobox', { name: 'Tell Tasks' })
  const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
  const tell = (over: Partial<TellMode> = {}): TellMode => ({
    kind: 'tell',
    onTell: vi.fn(async () => ({ reply: null })),
    extraFolders: [],
    onSetExtraFolders: vi.fn(async () => {}),
    folders: vi.fn(async () => ['/Users/me/work/harbor', '/Users/me/notes']),
    chooseFolder: vi.fn(async () => '/Users/me/picked'),
    ...over,
  })
  const chips = () => {
    const list = screen.queryByRole('list', { name: 'Extra folders' })
    return list ? within(list).queryAllByRole('listitem').map((c) => c.textContent) : []
  }

  it('sends the text and the attached files to Tasks, and shows its reply above the box', async () => {
    const onTell = vi.fn<TellMode['onTell']>(async () => ({ reply: 'Added a follow-up.' }))
    render(<SessionComposer mode={tell({ onTell })} placeholder="Tell Tasks..." />)
    expect(box()).toHaveAttribute('placeholder', 'Tell Tasks...')
    type('remind me Thursday')
    pasteFiles(box(), [new File(['shot-one'], 'shot.png', { type: 'image/png' })])
    await screen.findByRole('button', { name: 'Remove image 1' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onTell).toHaveBeenCalledWith('remind me Thursday', [{ mediaType: 'image/png', data: btoa('shot-one') }]))
    const reply = await screen.findByRole('status')
    expect(reply).toHaveTextContent('Added a follow-up.')
    expect(reply.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(screen.queryByRole('button', { name: 'Remove image 1' })).not.toBeInTheDocument()
  })

  it('attaches any file, as the other boxes do: a PDF goes with the message beside an image, and the picker offers every type', async () => {
    const onTell = vi.fn<TellMode['onTell']>(async () => ({ reply: null }))
    render(<SessionComposer mode={tell({ onTell })} />)
    expect(document.querySelector('input[type="file"]')).not.toHaveAttribute('accept')
    pasteFiles(box(), [new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }), new File(['shot-one'], 'shot.png', { type: 'image/png' })])
    await screen.findByRole('button', { name: 'Remove image 1' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    type('see this')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onTell).toHaveBeenCalledTimes(1))
    const [text, files] = onTell.mock.calls[0]!
    expect(text).toBe('see this')
    expect(files.map((f) => f.mediaType)).toEqual(['application/pdf', 'image/png'])
  })

  it('offers no model, folder or permission picker, and no / or @ menu; a ! message goes as typed', async () => {
    const commands = vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands: [], heldElsewhere: false }))
    const files = vi.fn(async (_target: CommandTarget) => ({ files: ['README.md'], truncated: false }))
    const onTell = vi.fn<TellMode['onTell']>(async () => ({ reply: null }))
    render(
      <CommandList.Provider value={commands}>
        <FileList.Provider value={files}>
          <SessionComposer mode={tell({ onTell })} />
        </FileList.Provider>
      </CommandList.Provider>,
    )
    expect(screen.queryByRole('button', { name: /^Model/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Folder:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Permissions/ })).not.toBeInTheDocument()
    type('/')
    type('look at @READ')
    await act(async () => undefined)
    expect(commands).not.toHaveBeenCalled()
    expect(files).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    type('!ls')
    expect(screen.queryByText(/Runs as a shell command/)).not.toBeInTheDocument()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onTell).toHaveBeenCalledWith('!ls', []))
    // Still none once the message has gone, well after anything typing could have started.
    expect(commands).not.toHaveBeenCalled()
    expect(files).not.toHaveBeenCalled()
  })

  it('reads "Tasks is reading it" while a message is out; the next message clears the last reply at once', async () => {
    let answer!: (v: { reply: string | null }) => void
    const onTell = vi
      .fn<TellMode['onTell']>()
      .mockResolvedValueOnce({ reply: 'Noted.' })
      .mockImplementationOnce(() => new Promise((r) => (answer = r)))
    render(<SessionComposer mode={tell({ onTell })} />)
    type('first')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('status')).toHaveTextContent('Noted.')
    type('second')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByText('Tasks is reading it')).toBeInTheDocument()
    expect(screen.queryByText('Noted.')).not.toBeInTheDocument()
    await act(async () => answer({ reply: null }))
    expect(screen.getByRole('status')).toHaveTextContent('Sent.')
    expect(screen.queryByText('Tasks is reading it')).not.toBeInTheDocument()
  })

  it('a failed message stays in the box with its error, in place of the reply', async () => {
    const onTell = vi.fn<TellMode['onTell']>().mockResolvedValueOnce({ reply: 'Noted.' }).mockRejectedValueOnce(new Error('Tasks is off'))
    render(<SessionComposer mode={tell({ onTell })} />)
    type('first')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('Noted.')
    type('close the Northwind one')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Tasks is off')
    expect(box()).toHaveValue('close the Northwind one')
    expect(screen.queryByText('Noted.')).not.toBeInTheDocument()
  })

  it('the + menu adds a Tasks default folder and a chip removes one, each saved as the whole list', async () => {
    const onSetExtraFolders = vi.fn<TellMode['onSetExtraFolders']>(async () => {})
    const mode = tell({ extraFolders: ['/Users/me/site'], onSetExtraFolders })
    const { rerender } = render(<SessionComposer mode={mode} />)
    expect(chips()).toEqual(['site'])
    fireEvent.click(screen.getByRole('button', { name: 'Add (Tell Tasks)' }))
    expect(within(screen.getByRole('menu', { name: 'Add' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['Attach files', 'Add folder', 'Paste last screenshot'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    // Tasks has no main folder: every recent one not added yet is offered.
    await waitFor(() =>
      expect(within(screen.getByRole('menu', { name: 'Add folder' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['harbor', 'notes', 'Choose folder…']),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'notes' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenCalledWith(['/Users/me/site', '/Users/me/notes']))
    // A folder save is not a message: the line never says Tasks is reading it.
    expect(screen.queryByText('Tasks is reading it')).not.toBeInTheDocument()
    rerender(<SessionComposer mode={{ ...mode, extraFolders: ['/Users/me/site', '/Users/me/notes'] }} />)
    expect(chips()).toEqual(['site', 'notes'])
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder site' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenLastCalledWith(['/Users/me/notes']))
  })

  it("names the box and its buttons for Tell Tasks, so they read apart from the new-session box's", () => {
    render(<SessionComposer mode={tell()} />)
    expect(screen.getByRole('combobox', { name: 'Tell Tasks' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Message' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add (Tell Tasks)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send (Tell Tasks)' })).toBeInTheDocument()
  })

  it('Add folder is off until the saved defaults are read (null), and no chip shows to remove', async () => {
    const onSetExtraFolders = vi.fn<TellMode['onSetExtraFolders']>(async () => {})
    const { rerender } = render(<SessionComposer mode={tell({ extraFolders: null, onSetExtraFolders })} />)
    expect(chips()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Add (Tell Tasks)' }))
    const add = screen.getByRole('menuitem', { name: 'Add folder' })
    expect(add).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(add)
    expect(screen.queryByRole('menu', { name: 'Add folder' })).not.toBeInTheDocument()
    expect(onSetExtraFolders).not.toHaveBeenCalled()
    // Read: the row turns on where it is (the menu stays open on it).
    rerender(<SessionComposer mode={tell({ extraFolders: ['/Users/me/site'], onSetExtraFolders })} />)
    expect(within(screen.getByRole('menu', { name: 'Add' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['Attach files', 'Add folder', 'Paste last screenshot'])
    // The recent folders, read when the menu opened, are in by now.
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Add folder' })).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    expect(await screen.findByRole('menu', { name: 'Add folder' })).toBeInTheDocument()
  })

  it('a folder main refuses shows its refusal and no reply line', async () => {
    const onSetExtraFolders = vi.fn(async () => {
      throw new Error("Error invoking remote method 'orbit:foryou:setExtraFolders': Error: Extra folder ~/.ssh is a protected folder")
    })
    render(<SessionComposer mode={tell({ onSetExtraFolders, chooseFolder: vi.fn(async () => '/Users/me/.ssh') })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add (Tell Tasks)' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Choose folder…' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra folder ~/.ssh is a protected folder')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('FolderSet', () => {
  it('a Choose folder… that rejects is logged and adds nothing', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onAdd = vi.fn()
    const failure = new Error('dialog failed')
    render(<FolderSet chips={null} menu={{ recent: [], onAdd, onChoose: vi.fn(async () => Promise.reject(failure)) }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(logged).toHaveBeenCalledWith('[orbit] choosing a folder failed:', failure))
    expect(onAdd).not.toHaveBeenCalled()
    logged.mockRestore()
  })

  it('shows each extra folder as a chip, a missing one marked with its remove still there', () => {
    const onRemove = vi.fn()
    render(<FolderChips extras={['/Users/me/site', '/Users/me/notes']} missing={new Set(['/Users/me/notes'])} onRemove={onRemove} />)
    const items = within(screen.getByRole('list', { name: 'Extra folders' })).getAllByRole('listitem')
    expect(items.map((c) => [c.textContent, c.getAttribute('title'), c.getAttribute('data-missing')])).toEqual([
      ['site', '/Users/me/site', null],
      ['notes', '/Users/me/notes is gone', 'true'],
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder notes' }))
    expect(onRemove).toHaveBeenCalledWith('/Users/me/notes')
  })

  it('with useExtraFolders: a chip removes, and its own menu offers the recent folders not added, read once it opens', async () => {
    const save = vi.fn(async (_next: string[]) => {})
    const recent = vi.fn(async () => ['/Users/me/work/harbor', '/Users/me/site', '/Users/me/docs'])
    const Harness = (props: ExtraFolderOptions) => {
      const { chips, menu } = useExtraFolders(useAction(), props)
      return <FolderSet chips={chips} menu={menu} />
    }
    const options = { main: '/Users/me/work/harbor', recent, save, chooseFolder: vi.fn(async () => '/Users/me/picked') }
    render(<Harness extras={['/Users/me/site', '/Users/me/notes']} {...options} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder site' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(['/Users/me/notes']))
    expect(recent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }))
    // The main folder and one already added are not offered.
    await waitFor(() =>
      expect(within(screen.getByRole('menu', { name: 'Add folder' })).getAllByRole('menuitem').map((r) => r.textContent)).toEqual(['docs', 'Choose folder…']),
    )
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' }))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(['/Users/me/site', '/Users/me/notes', '/Users/me/picked']))
    expect(recent).toHaveBeenCalledTimes(1)
  })
})

describe("SessionComposer's Add to a shift", () => {
  type TellMode = Extract<ComposerMode, { kind: 'tell' }>
  const target = (over: Partial<ShiftTarget> = {}) => {
    const add = vi.fn(async (item: NewShiftItem): Promise<ShiftItem> => ({ ...item, id: 'item-new' }) as unknown as ShiftItem)
    return { add, target: { shifts: { add }, onOpenShifts: vi.fn(), ...over } satisfies ShiftTarget }
  }
  const addButton = (name = 'Add to a shift') => screen.queryByRole('button', { name })
  /** A new-session box with its folder read, so it has one to give. */
  async function startBox(mode: Extract<ComposerMode, { kind: 'start' }>) {
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: /^Folder: / })
  }

  it('Home’s box adds its words to Night shift in its folder, on the shift model, then empties and names the folder, with Open Shifts', async () => {
    const { add, target: shift } = target()
    await startBox(startMode({ shift }))
    type('Tidy the export tests')
    fireEvent.click(addButton()!)
    await waitFor(() =>
      expect(add).toHaveBeenCalledExactlyOnceWith({
        task: 'Tidy the export tests',
        folder: '/Users/me/work/harbor',
        model: null,
        effort: null,
        check: '',
        sourceRunId: null,
        groupId: 'night',
      }),
    )
    await waitFor(() => expect(box()).toHaveValue(''))
    const added = await screen.findByRole('status')
    expect(added).toHaveTextContent('Added to Night shift in harbor')
    fireEvent.click(within(added).getByRole('button', { name: 'Open Shifts' }))
    expect(shift.onOpenShifts).toHaveBeenCalledTimes(1)
  })

  it('a model picked in the box goes with the work, as on the Shifts page', async () => {
    const { add, target: shift } = target()
    await startBox(startMode({ shift }))
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Astra' }))
    fireEvent.click(screen.getByRole('button', { name: /^Effort: / }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Low' }))
    type('Tidy the export tests')
    fireEvent.click(addButton()!)
    await waitFor(() => expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: 'gpt-6.2-astra', effort: 'low' })))
  })

  it('Scratch, with no folder worked in yet, is refused, saying why, and keeps the words', async () => {
    const { add, target: shift } = target()
    await startBox(startMode({ shift, folders: vi.fn(async () => []) }))
    type('Tidy the export tests')
    fireEvent.click(addButton()!)
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_SHIFT_FOLDER)
    expect(add).not.toHaveBeenCalled()
    expect(box()).toHaveValue('Tidy the export tests')
    expect(screen.queryByText(/Added to Night shift/)).toBeNull()
  })

  // Main trims the words and refuses none ("Say what to do"): the box passes them as typed and shows its refusal.
  it.each([
    ['empty words', '   ', 'Say what to do'],
    ['a session it was added from that is gone', 'Tidy the export tests', 'The session it was added from is gone'],
  ])('a refusal from main (%s) says why and keeps the words', async (_, words, why) => {
    const { add, target: shift } = target()
    add.mockRejectedValueOnce(new Error(why))
    await startBox(startMode({ shift }))
    type(words)
    fireEvent.click(addButton()!)
    expect(await screen.findByRole('alert')).toHaveTextContent(why)
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ task: words }))
    expect(box()).toHaveValue(words)
    expect(screen.queryByText(/Added to Night shift/)).toBeNull()
  })

  it('is not offered without a shift to add to', async () => {
    await startBox(startMode())
    expect(box()).toBeInTheDocument()
    expect(addButton()).toBeNull()
  })

  it('is offered once the box has read its folders, never refusing a folder it has not read yet', async () => {
    const { target: shift } = target()
    let read!: (folders: string[]) => void
    render(<SessionComposer mode={startMode({ shift, folders: vi.fn(() => new Promise<string[]>((resolve) => (read = resolve))) })} />)
    type('Tidy the export tests')
    expect(addButton()).toBeNull()
    await act(async () => read(['/Users/me/work/harbor']))
    expect(await screen.findByRole('button', { name: 'Add to a shift' })).toBeEnabled()
  })

  it('takes one way out at a time: Add waits while a send goes, and Send while an add goes', async () => {
    const { add, target: shift } = target()
    let started!: () => void
    const onStart = vi.fn(() => new Promise<void>((resolve) => (started = resolve)))
    await startBox(startMode({ shift, onStart }))
    type('Tidy the export tests')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1))
    expect(addButton()).toBeDisabled()
    await act(async () => started())
    await waitFor(() => expect(addButton()).toBeEnabled())
    expect(add).not.toHaveBeenCalled()

    let added!: () => void
    add.mockImplementationOnce((item) => new Promise((resolve) => (added = () => resolve({ ...item, id: 'item-new' } as unknown as ShiftItem))))
    type('Audit the billing retries')
    fireEvent.click(addButton()!)
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(addButton()).toBeDisabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await act(async () => added())
    await waitFor(() => expect(box()).toHaveValue(''))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  it('its line under the box goes once new words are typed', async () => {
    const { target: shift } = target()
    await startBox(startMode({ shift }))
    type('Tidy the export tests')
    fireEvent.click(addButton()!)
    expect(await screen.findByRole('status')).toHaveTextContent('Added to Night shift in harbor')
    type('Next')
    expect(screen.queryByText(/Added to Night shift/)).toBeNull()
  })

  it('is not offered on the dot, which runs nowhere on this Mac, and comes back on switching away', async () => {
    const bridge = createFixtureBridge({ settings: { 'agent.preferred': 'claude' }, agents: everyAgent('installed'), dot: DOT_PREVIEWS.ready })
    const { target: shift } = target()
    render(
      <AgentsProvider bridge={bridge}>
        <DotProvider bridge={bridge}>
          <SessionComposer mode={startMode({ shift, settings: bridge.settings })} />
        </DotProvider>
      </AgentsProvider>,
    )
    await screen.findByRole('button', { name: /^Folder: / })
    expect(addButton()).toBeInTheDocument()
    const pick = async (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
      fireEvent.click(await screen.findByRole('option', { name }))
      await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName(`Model: ${name}`))
    }
    await pick(dotDisplayName(DOT_PREVIEWS.ready!))
    expect(addButton()).toBeNull()
    await pick('Opus 5.5')
    expect(addButton()).toBeInTheDocument()
  })

  it('a new child session’s box adds the work in its folder, linked to the thread it is in', async () => {
    const { add, target: shift } = target({ sourceRunId: 'top' })
    const defaults: ChildDefaults = {
      parent: { type: 'run', id: 'top' },
      provider: 'codex',
      model: 'gpt-6.2-astra',
      fast: false,
      effort: null,
      folder: '/Users/me/work/parent-app',
      extraFolders: [],
      forkBlocked: { claude: null, codex: null, gemini: null, copilot: 'Copilot sessions do not support forks', dot: FORK_INTO_DOT },
      live: false,
    }
    render(<SessionComposer mode={startMode({ child: { defaults, onCancel: vi.fn() }, shift })} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    type('Follow up on the review')
    fireEvent.click(addButton()!)
    // The top session's model shows, but none was picked here: the work runs on the shift model.
    await waitFor(() =>
      expect(add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ task: 'Follow up on the review', folder: '/Users/me/work/parent-app', model: null, effort: null, sourceRunId: 'top' }),
      ),
    )
    expect(await screen.findByRole('status')).toHaveTextContent('Added to Night shift in parent-app')
  })

  describe('in Tell Tasks', () => {
    const tellBox = () => screen.getByRole('combobox', { name: 'Tell Tasks' })
    const tell = (shift: TellMode['shift']): TellMode => ({
      kind: 'tell',
      onTell: vi.fn(async () => ({ reply: null })),
      extraFolders: [],
      onSetExtraFolders: vi.fn(async () => {}),
      folders: vi.fn(async () => ['/Users/me/work/harbor']),
      chooseFolder: vi.fn(async () => null),
      ...(shift ? { shift } : {}),
    })

    it('adds the words on the shift model in the folder read when pressed, names it, and never tells Tasks', async () => {
      const { add, target: base } = target()
      const folder = vi.fn(async () => '/Users/me/work/billing')
      const mode = tell({ ...base, folder })
      render(<SessionComposer mode={mode} />)
      // Named for its box: the new-session box beside it has its own.
      const button = addButton('Add to a shift (Tell Tasks)')!
      expect(folder).not.toHaveBeenCalled()
      fireEvent.change(tellBox(), { target: { value: 'Rename the webhook handlers' } })
      fireEvent.click(button)
      await waitFor(() =>
        expect(add).toHaveBeenCalledExactlyOnceWith({
          task: 'Rename the webhook handlers',
          folder: '/Users/me/work/billing',
          model: null,
          effort: null,
          check: '',
          sourceRunId: null,
          groupId: 'night',
        }),
      )
      expect(await screen.findByText('Added to Night shift in billing')).toBeInTheDocument()
      await waitFor(() => expect(tellBox()).toHaveValue(''))
      expect(mode.onTell).not.toHaveBeenCalled()
    })

    it('with no folder worked in yet, refuses, saying where to add it, and keeps the words', async () => {
      const { add, target: base } = target()
      render(<SessionComposer mode={tell({ ...base, folder: async () => null })} />)
      fireEvent.change(tellBox(), { target: { value: 'Rename the webhook handlers' } })
      fireEvent.click(addButton('Add to a shift (Tell Tasks)')!)
      expect(await screen.findByRole('alert')).toHaveTextContent(NO_TELL_FOLDER)
      expect(add).not.toHaveBeenCalled()
      expect(tellBox()).toHaveValue('Rename the webhook handlers')
    })

    it('is not offered without a shift to add to', () => {
      render(<SessionComposer mode={tell(undefined)} />)
      expect(tellBox()).toBeInTheDocument()
      expect(addButton('Add to a shift (Tell Tasks)')).toBeNull()
    })
  })
})
