import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { CommandList, useSlashMenu } from '../../src/renderer/composer/useSlashMenu'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import type { SessionRef } from '../../src/shared/thread'

const COMMANDS: SlashCommand[] = [
  { name: 'review', description: 'Review uncommitted changes, or what you describe', source: 'codex' },
  { name: 'simplify', description: 'Review changed code for reuse and simplification', source: 'claude' },
  { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
]
const SESSION: SessionRef = { type: 'run', id: 'r1' }

function renderReply({
  commands = COMMANDS,
  heldElsewhere = false,
  list = vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands, heldElsewhere })),
  onClear,
}: { commands?: SlashCommand[]; heldElsewhere?: boolean; list?: (target: CommandTarget) => Promise<CommandListing>; onClear?: () => void } = {}) {
  const onReply = vi.fn(async () => {})
  render(
    <CommandList.Provider value={list}>
      <SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply, session: SESSION }} {...(onClear ? { onClear } : {})} />
    </CommandList.Provider>,
  )
  return { list, onReply }
}

const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const menu = () => screen.findByRole('listbox', { name: 'Commands' })
const names = () => within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').map((o) => o.querySelector('span > *')?.textContent)

describe('the / menu', () => {
  it("opens on a leading slash and lists the target's commands with source labels", async () => {
    const { list } = renderReply()
    expect(box()).toHaveAttribute('aria-autocomplete', 'list')
    expect(box()).toHaveAttribute('aria-expanded', 'false')
    type('/')
    const listbox = await menu()
    expect(list).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledWith({ session: SESSION })
    const options = within(listbox).getAllByRole('option')
    expect(options).toHaveLength(3)
    expect(options[0]).toHaveTextContent('/review')
    expect(options[0]).toHaveTextContent('Review uncommitted changes, or what you describe')
    expect(options[0]).toHaveTextContent('Codex')
    expect(options[1]).toHaveTextContent('Claude')
    expect(options[2]).toHaveTextContent('Built-in')
    expect(box()).toHaveAttribute('aria-expanded', 'true')
    expect(box()).toHaveAttribute('aria-controls', listbox.id)
  })

  it('opens above the box, whatever the room under it', async () => {
    renderReply()
    type('/')
    const panel = (await menu()).parentElement!
    expect(panel.style.top).toBe('auto')
    expect(panel.style.bottom).toBe('calc(100% + 4px)')
  })

  it('filters as you type, fetching once per opening', async () => {
    const { list } = renderReply()
    type('/')
    await menu()
    type('/s')
    expect(names()).toEqual(['/simplify'])
    type('/co')
    expect(names()).toEqual(['/compact'])
    // A match inside the name counts too.
    type('/i')
    expect(names()).toEqual(['/review', '/simplify'])
    type('/xyz')
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('does not open for a slash after the first character', async () => {
    const { list } = renderReply()
    type('see /review')
    type('see /')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
  })

  it('Enter or Tab completes to "/name " without sending', async () => {
    const { onReply } = renderReply()
    type('/rev')
    await menu()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/review ')
    expect(onReply).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    type('/sim')
    await menu()
    fireEvent.keyDown(box(), { key: 'Tab' })
    expect(box()).toHaveValue('/simplify ')
    expect(onReply).not.toHaveBeenCalled()
  })

  it('a second Enter sends', async () => {
    const { onReply } = renderReply()
    type('/rev')
    await menu()
    fireEvent.keyDown(box(), { key: 'Enter' })
    type('/review the auth flow')
    fireEvent.keyDown(box(), { key: 'Enter' })
    // Completed from the menu: named with the message, so main refuses it if it has gone since (C5).
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/review the auth flow', [], 'review'))
  })

  it('a click on a row completes it, and focus stays in the box', async () => {
    renderReply()
    box().focus()
    type('/')
    const listbox = await menu()
    const row = within(listbox).getByRole('option', { name: /\/compact/ })
    // The menu keeps focus in the box on a press.
    expect(fireEvent.mouseDown(row)).toBe(false)
    fireEvent.click(row)
    expect(box()).toHaveValue('/compact ')
    expect(box()).toHaveFocus()
  })

  it('an IME Enter never completes', async () => {
    const { onReply } = renderReply()
    type('/rev')
    await menu()
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 })
    expect(box()).toHaveValue('/rev')
    expect(screen.getByRole('listbox', { name: 'Commands' })).toBeInTheDocument()
    expect(onReply).not.toHaveBeenCalled()
  })

  it('Escape closes the menu and keeps the text, until the text changes', async () => {
    const { list } = renderReply()
    type('/rev')
    await menu()
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(box()).toHaveValue('/rev')
    expect(box()).toHaveAttribute('aria-expanded', 'false')
    // Closed, Enter sends as text again.
    type('/revi')
    expect(await menu()).toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('arrow keys move the active row; aria-activedescendant follows', async () => {
    renderReply()
    type('/')
    const options = within(await menu()).getAllByRole('option')
    expect(box()).toHaveAttribute('aria-activedescendant', options[0]!.id)
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    expect(box()).toHaveAttribute('aria-activedescendant', options[1]!.id)
    expect(options[1]).toHaveAttribute('aria-selected', 'true')
    expect(options[0]).toHaveAttribute('aria-selected', 'false')
    fireEvent.keyDown(box(), { key: 'ArrowUp' })
    fireEvent.keyDown(box(), { key: 'ArrowUp' })
    // Wraps to the last row.
    expect(box()).toHaveAttribute('aria-activedescendant', options[2]!.id)
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/compact ')
  })

  it('no menu, Orbit\'s own included, for a session another app holds (C8)', async () => {
    const onClear = vi.fn()
    const { list, onReply } = renderReply({ heldElsewhere: true, commands: [], onClear })
    type('/')
    await waitFor(() => expect(list).toHaveBeenCalled())
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(box()).toHaveAttribute('aria-expanded', 'false')
    // Enter is a send again, /clear included.
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/clear', []))
    expect(onClear).not.toHaveBeenCalled()
  })

  it("Orbit's own are offered beside an empty list for a target nobody else holds (C8)", async () => {
    const onClear = vi.fn()
    renderReply({ commands: [], onClear })
    type('/')
    const options = within(await menu()).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual([expect.stringMatching(/^\/clear/)])
  })

  it('a pasted /clear with arguments runs Orbit\'s, though the menu never opened (C8)', async () => {
    const onClear = vi.fn()
    const { list, onReply } = renderReply({ onClear })
    type('/clear and start over')
    expect(list).not.toHaveBeenCalled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1))
    expect(onReply).not.toHaveBeenCalled()
    expect(box()).toHaveValue('')
  })

  it('/clear sent while the list is still on its way waits for it before deciding (B7)', async () => {
    const onClear = vi.fn()
    let answer!: (l: CommandListing) => void
    const list = vi.fn(() => new Promise<CommandListing>((r) => (answer = r)))
    const { onReply } = renderReply({ onClear, list, heldElsewhere: true })
    type('/')
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await Promise.resolve()
    expect(onClear).not.toHaveBeenCalled()
    expect(onReply).not.toHaveBeenCalled()
    answer({ commands: [], heldElsewhere: false })
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1))
    expect(onReply).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('a /clear waiting on the list does nothing once the box changed; text sent meanwhile goes at once (R9)', async () => {
    const onClear = vi.fn()
    let answer!: (l: CommandListing) => void
    const list = vi.fn(() => new Promise<CommandListing>((r) => (answer = r)))
    const { onReply } = renderReply({ onClear, list })
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    // Chad changes his mind before the list answers, and sends words instead.
    type('Actually, keep going')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('Actually, keep going', []))
    answer({ commands: [], heldElsewhere: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(onClear).not.toHaveBeenCalled()
    expect(onReply).toHaveBeenCalledTimes(1)
  })

  it('a /clear waiting on the list does nothing once the composer moved to another target (R9)', async () => {
    const run = vi.fn()
    const deliver = vi.fn()
    const answers: ((l: CommandListing) => void)[] = []
    const list = vi.fn(() => new Promise<CommandListing>((r) => answers.push(r)))
    const clear = { command: { name: 'clear', description: 'Start a new session', source: 'orbit' as const }, run }
    const props = (target: CommandTarget) => ({ text: '/clear', setText: vi.fn(), target, orbit: [clear], canSend: true, list })
    const { result, rerender } = renderHook((p: ReturnType<typeof props>) => useSlashMenu(p), { initialProps: props({ provider: 'claude', folder: '/w/a' }) })
    act(() => result.current.sendOrRun('/clear', deliver))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    // The same box now targets another provider (a new run's picker changed) before the list answers.
    rerender(props({ provider: 'codex', folder: '/w/a' }))
    // The first target's list answers (the new target's too).
    await act(async () => answers.forEach((r) => r({ commands: [], heldElsewhere: false })))
    expect(run).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('a /clear waiting on the list stays void once the box or target changed, even changed back; only the latest send decides (F9)', async () => {
    const run = vi.fn()
    const deliver = vi.fn()
    const answers: ((l: CommandListing) => void)[] = []
    const list = vi.fn(() => new Promise<CommandListing>((r) => answers.push(r)))
    const clear = { command: { name: 'clear', description: 'Start a new session', source: 'orbit' as const }, run }
    const A: CommandTarget = { provider: 'claude', folder: '/w/a' }
    const props = (text: string, target: CommandTarget) => ({ text, setText: vi.fn(), target, orbit: [clear], canSend: true, list })
    const { result, rerender } = renderHook((p: ReturnType<typeof props>) => useSlashMenu(p), { initialProps: props('/clear', A) })
    act(() => result.current.sendOrRun('/clear', deliver))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    // Edited, then typed back as it was; the composer moved to another target and back.
    rerender(props('/clea', A))
    rerender(props('/clear', A))
    rerender(props('/clear', { provider: 'codex', folder: '/w/a' }))
    rerender(props('/clear', A))
    await act(async () => answers.forEach((r) => r({ commands: [], heldElsewhere: false })))
    expect(run).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('a /clear sent again after an edit decides once, as the latest send; the one before it stays void (F9)', async () => {
    const run = vi.fn()
    const deliver = vi.fn()
    let answer!: (l: CommandListing) => void
    const list = vi.fn(() => new Promise<CommandListing>((r) => (answer = r)))
    const clear = { command: { name: 'clear', description: 'Start a new session', source: 'orbit' as const }, run }
    const A: CommandTarget = { provider: 'claude', folder: '/w/a' }
    const props = (text: string) => ({ text, setText: vi.fn(), target: A, orbit: [clear], canSend: true, list })
    const { result, rerender } = renderHook((p: ReturnType<typeof props>) => useSlashMenu(p), { initialProps: props('/clear') })
    act(() => result.current.sendOrRun('/clear', deliver))
    rerender(props('/clea'))
    rerender(props('/clear'))
    act(() => result.current.sendOrRun('/clear', deliver))
    await act(async () => answer({ commands: [], heldElsewhere: false }))
    expect(run).toHaveBeenCalledTimes(1)
    expect(deliver).not.toHaveBeenCalled()
  })

  it("a list that fails still lets Orbit's own run (B7)", async () => {
    const onClear = vi.fn()
    const { onReply } = renderReply({ onClear, list: vi.fn(async () => Promise.reject(new Error('Codex is not running'))) })
    type('/clear')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1))
    expect(onReply).not.toHaveBeenCalled()
  })

  it('typed without the menu, a command goes with no command named (C5)', async () => {
    const { onReply } = renderReply()
    type('/review now')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('/review now', []))
  })

  it('a list that fails to load says why in the menu, until what is typed matches nothing', async () => {
    renderReply({ list: vi.fn(async (): Promise<CommandListing> => Promise.reject(new Error('Codex is not running'))) })
    type('/')
    expect(await screen.findByRole('alert')).toHaveTextContent('Commands did not load: Codex is not running')
    type('/rev')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(box()).toHaveAttribute('aria-expanded', 'false')
  })

  it("a list that comes back after the target changed is not shown for the new target (R8)", async () => {
    let answerOld!: (l: CommandListing) => void
    const list = vi.fn((target: CommandTarget): Promise<CommandListing> => {
      const id = 'session' in target ? target.session.id : ''
      if (id === 'r1') return new Promise((r) => (answerOld = r))
      return Promise.resolve({ commands: [{ name: 'newer', description: 'For the new session', source: 'claude' }], heldElsewhere: false })
    })
    const onReply = vi.fn(async () => {})
    const at = (session: SessionRef) => (
      <CommandList.Provider value={list}>
        <SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply, session }} />
      </CommandList.Provider>
    )
    const { rerender } = render(at(SESSION))
    type('/')
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    // The composer moves to another session while the first one's list is still on its way.
    rerender(at({ type: 'run', id: 'r2' }))
    await menu()
    expect(names()).toEqual(['/newer'])
    // The first session's list comes back late: the new session's menu stays.
    answerOld({ commands: [{ name: 'older', description: 'For the first session', source: 'codex' }], heldElsewhere: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(names()).toEqual(['/newer'])
  })

  it('the active row is the one named exactly what is typed', async () => {
    renderReply({
      commands: [
        { name: 'review-pr', description: 'Review a pull request', source: 'repo' },
        { name: 'review', description: 'Review uncommitted changes, or what you describe', source: 'codex' },
      ],
    })
    type('/review')
    const options = within(await menu()).getAllByRole('option')
    expect(box()).toHaveAttribute('aria-activedescendant', options[1]!.id)
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('/review ')
  })
})
