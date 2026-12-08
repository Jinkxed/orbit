import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import type { ComposerMode } from '../../src/renderer/composer/SessionComposer'
import { newDraft } from '../../src/renderer/composer/drafts'
import { CommandList } from '../../src/renderer/composer/useSlashMenu'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ModelsProvider } from '../../src/renderer/state/useModels'
import { everyAgent } from '../../src/shared/agents'
import { CODEX_COMMANDS, ORBIT_COMMANDS } from '../../src/shared/commands'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import { setDiscovered } from '../../src/shared/models'
import { FORK_CONTEXT_AS_OF, FORK_INTO_DOT } from '../../src/shared/thread'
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

const box = () => screen.getByRole('combobox', { name: 'Message' })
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
    await screen.findByRole('button', { name: 'Folder: vale' })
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
    await screen.findByRole('button', { name: 'Folder: vale' })
    type('Ship it')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(box()).toHaveValue(''))
    cleanup()
    render(<SessionComposer mode={startMode({ onStart: vi.fn(async () => Promise.reject(new Error('no'))) })} draft={draft} />)
    expect(box()).toHaveValue('')
    await screen.findByRole('button', { name: 'Folder: vale' })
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
    forkBlocked: { claude: null, codex: "Orbit cannot read this session's record to fork it", gemini: null, dot: FORK_INTO_DOT },
    forkMode: { claude: 'context', codex: 'native', gemini: 'context', dot: 'context' },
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

  it('a fork from a Cowork parent carries its context on its own provider too, so a working one shows the note', async () => {
    const context = { claude: 'context', codex: 'context', gemini: 'context', dot: 'context' } as const
    const { mode } = childMode(defaults({ provider: 'claude', model: 'claude-opus-5-5', live: true, forkBlocked: { claude: null, codex: null, gemini: null, dot: FORK_INTO_DOT }, forkMode: context }))
    render(<SessionComposer mode={mode} />)
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    fireEvent.click(forkChoice())
    expect(screen.getByText(FORK_CONTEXT_AS_OF)).toBeInTheDocument()
  })

  it('a native fork from a working parent is off, so it never shows the context note', async () => {
    const { mode } = childMode(defaults({ live: true, forkBlocked: { claude: null, codex: "Fork once this session's turn ends", gemini: null, dot: FORK_INTO_DOT } }))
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
    expect(await screen.findByRole('button', { name: 'Folder: vale' })).toBeInTheDocument()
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

  it("lists the picked provider's commands in the picked folder, and /model opens the model picker", async () => {
    const fetch = list()
    const mode = startMode()
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={mode} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: vale' })
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(fetch).toHaveBeenCalledWith({ provider: 'claude', folder: '/Users/me/work/vale' })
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
    await screen.findByRole('button', { name: 'Folder: vale' })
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
    await screen.findByRole('button', { name: 'Folder: vale' })
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    type('/')
    await commandMenu()
    expect(fetch).toHaveBeenCalledWith({ provider: 'codex', folder: '/Users/me/work/vale' })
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
        <SessionComposer mode={reply(onReply)} onClear={onClear} />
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
        <SessionComposer mode={reply(onReply)} onClear={onClear} />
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
        <SessionComposer mode={reply(onReply)} onClear={onClear} />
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
    const d = { parent: { type: 'run', id: 'top' }, provider: 'codex', model: 'gpt-6.2-astra', fast: false, effort: null, folder: '/Users/me/work/parent-app', forkBlocked: { claude: null, codex: 'no', gemini: null, dot: FORK_INTO_DOT }, forkMode: { claude: 'context', codex: 'native', gemini: 'context', dot: 'context' }, live: false } as const
    const fetch = list()
    const mode = startMode({ child: { defaults: { ...d, forkBlocked: { ...d.forkBlocked }, forkMode: { ...d.forkMode } }, onCancel: vi.fn() } })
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

  it('a child forked from a Cowork session has no menu on its own provider: it starts from its context, never a command', async () => {
    const fetch = list()
    const defaults: ChildDefaults = {
      parent: { type: 'outside', id: 'cowork' }, provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: null, folder: '/Users/me/work/parent-app',
      forkBlocked: { claude: null, codex: null, gemini: null, dot: FORK_INTO_DOT },
      forkMode: { claude: 'context', codex: 'context', gemini: 'context', dot: 'context' },
      live: false,
    }
    render(
      <CommandList.Provider value={fetch}>
        <SessionComposer mode={startMode({ child: { defaults, onCancel: vi.fn() } })} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: parent-app' })
    fireEvent.click(screen.getByRole('radio', { name: 'Fork' }))
    type('/')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('/clear does not run while replying is blocked', async () => {
    const onClear = vi.fn()
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={reply()} onClear={onClear} blocked="Claude holds this session" />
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
        <SessionComposer mode={startMode()} onClear={vi.fn()} />
      </CommandList.Provider>,
    )
    await screen.findByRole('button', { name: 'Folder: vale' })
    type('/')
    const options = within(await commandMenu()).getAllByRole('option')
    expect(options.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining('/clear'))
  })

  it('without a folder there is no target, so no menu', async () => {
    // Only a new session under a card can lack one: its top session names none and nothing is recent.
    const d = { parent: { type: 'run', id: 'top' }, provider: 'claude', model: 'claude-opus-5-5', fast: false, effort: null, folder: null, forkBlocked: { claude: null, codex: null, gemini: null, dot: FORK_INTO_DOT }, forkMode: { claude: 'native', codex: 'context', gemini: 'context', dot: 'context' }, live: false } as const
    render(
      <CommandList.Provider value={list()}>
        <SessionComposer mode={startMode({ folders: vi.fn(async () => []), child: { defaults: { ...d, forkBlocked: { ...d.forkBlocked }, forkMode: { ...d.forkMode } }, onCancel: vi.fn() } })} />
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
        <SessionComposer mode={claudeReply(onReply)} onClear={onClear} />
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
        <SessionComposer mode={claudeReply(onReply)} onClear={onClear} />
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
    await screen.findByRole('button', { name: 'Folder: vale' })
    fireEvent.click(screen.getByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: 'GPT-6.2 Sol' }))
    type('/goal')
    await commandMenu()
    expect(fetch).toHaveBeenCalledWith({ provider: 'codex', folder: '/Users/me/work/vale' })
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
