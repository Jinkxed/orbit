import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { FORK_CONTEXT_AS_OF } from '../../src/shared/thread'
import type { ChildDefaults } from '../../src/shared/thread'
import type { OrbitBridge } from '../../src/shared/types'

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
    folders: vi.fn(async () => ['/Users/me/work/vale', '/Users/me/notes']),
    chooseFolder: vi.fn(async () => '/Users/me/picked'),
    settings: fakeSettings(),
    ...over,
  }
}

const box = () => screen.getByRole('textbox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })

describe('SessionComposer', () => {
  it('Enter sends with the picked model, folder and permissions; Shift+Enter does not', async () => {
    const mode = startMode()
    render(<SessionComposer mode={mode} placeholder="Ask Claude, Codex or Gemini to do anything" />)
    expect(box()).toHaveAttribute('placeholder', 'Ask Claude, Codex or Gemini to do anything')
    // The newest recent folder is the default.
    expect(await screen.findByRole('button', { name: 'Folder: vale' })).toBeInTheDocument()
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
        folder: '/Users/me/work/vale',
        permissionProfile: 'auto',
        text: 'Draft the release notes',
      }),
    )
    await waitFor(() => expect(box()).toHaveValue(''))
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
    render(<SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work/vale', onReply: vi.fn(async () => {}) }} />)
    expect(screen.getByText('GPT-6.2 Sol')).toBeInTheDocument()
    expect(screen.getByText('vale')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Folder:/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Permissions:/ })).not.toBeInTheDocument()
  })

  it('the folder and permission pickers set what is sent, and are remembered', async () => {
    const settings = fakeSettings()
    const mode = startMode({ settings })
    render(<SessionComposer mode={mode} />)
    // Another recent folder.
    fireEvent.click(await screen.findByRole('button', { name: 'Folder: vale' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Folder' })).getByRole('menuitem', { name: 'notes' }))
    expect(screen.getByRole('button', { name: 'Folder: notes' })).toBeInTheDocument()
    // Then one from the native dialog.
    fireEvent.click(screen.getByRole('button', { name: 'Folder: notes' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose folder…' }))
    expect(await screen.findByRole('button', { name: 'Folder: picked' })).toBeInTheDocument()
    expect(mode.chooseFolder).toHaveBeenCalled()
    // Full access.
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Auto' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permissions' })).getByRole('menuitem', { name: 'Full access' }))
    expect(screen.getByRole('button', { name: 'Permissions: Full access' })).toBeInTheDocument()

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
    expect(await screen.findByRole('button', { name: 'Folder: vale' })).toBeInTheDocument()
  })

  it('without a folder, send waits for one to be chosen', async () => {
    const mode = startMode({ folders: vi.fn(async () => []) })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Folder: Choose folder' })).toBeInTheDocument()
    type('Anything')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByText('Choose a folder to start in')).toBeInTheDocument()
  })

  it('a remembered pick that fails to save goes back and says why', async () => {
    const settings = fakeSettings()
    vi.mocked(settings.set).mockRejectedValueOnce(new Error('Disk full'))
    render(<SessionComposer mode={startMode({ settings })} />)
    await screen.findByRole('button', { name: 'Folder: vale' })
    fireEvent.click(screen.getByRole('button', { name: 'Permissions: Auto' }))
    fireEvent.click(within(screen.getByRole('menu', { name: 'Permissions' })).getByRole('menuitem', { name: 'Full access' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: Disk full')
    expect(screen.getByRole('button', { name: 'Permissions: Auto' })).toBeInTheDocument()
  })

  it('a remembered pick that cannot be read says so and starts from the most recent folder', async () => {
    const settings = fakeSettings({ 'composer.folder': '/Users/me/notes' })
    vi.mocked(settings.get).mockRejectedValue(new Error('locked'))
    render(<SessionComposer mode={startMode({ settings })} />)
    expect(await screen.findByRole('button', { name: 'Folder: vale' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^Could not read: locked$/))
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
    forkBlocked: { claude: null, codex: "Orbit cannot read this session's record to fork it", gemini: null },
    live: false,
    ...over,
  })
  const childMode = (d = defaults(), over: Partial<Extract<ComposerMode, { kind: 'start' }>> = {}) => {
    const onCancel = vi.fn()
    return { onCancel, mode: startMode({ child: { defaults: d, onCancel }, settings: fakeSettings({ 'composer.folder': '/Users/me/notes' }), ...over }) }
  }
  const forkChoice = () => screen.getByRole('radio', { name: 'Fork' })
  const freshChoice = () => screen.getByRole('radio', { name: 'Fresh' })

  it('a child of a fast session starts fast on its model', async () => {
    const mode = startMode({ child: { defaults: defaults({ provider: 'claude', model: 'claude-opus-5-5', fast: true }), onCancel: vi.fn() } })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Model: Opus 5.5 · High · Fast' })).toBeInTheDocument()
  })

  it('a child starts at its top session’s effort', async () => {
    const mode = startMode({ child: { defaults: defaults({ provider: 'claude', model: 'claude-opus-5-5', effort: 'max' }), onCancel: vi.fn() } })
    render(<SessionComposer mode={mode} />)
    expect(await screen.findByRole('button', { name: 'Model: Opus 5.5 · Max' })).toBeInTheDocument()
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
        effort: null,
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

  it('a native fork from a working parent is off, so it never shows the context note', async () => {
    const { mode } = childMode(defaults({ live: true, forkBlocked: { claude: null, codex: "Fork once this session's turn ends", gemini: null } }))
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
    fireEvent.click(screen.getByRole('button', { name: 'Model: Opus 5.5 · High' }))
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
    expect(await screen.findByRole('button', { name: 'Folder: vale' })).toBeInTheDocument()
    expect(mode.settings.get).not.toHaveBeenCalledWith('composer.folder')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
  })
})
