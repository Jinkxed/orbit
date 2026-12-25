import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { CommandList, FILE_ROWS, FileList, filterFiles, triggerAt, useSlashMenu } from '../../src/renderer/composer/useSlashMenu'
import * as commandCatalog from '../../src/shared/commands'
import type { CommandListing, CommandTarget, SlashCommand } from '../../src/shared/commands'
import type { FileListing } from '../../src/shared/files'
import type { SessionRef } from '../../src/shared/thread'

const COMMANDS: SlashCommand[] = [
  { name: 'review', description: 'Review uncommitted changes, or what you describe', source: 'codex' },
  { name: 'simplify', description: 'Review changed code for reuse and simplification', source: 'claude' },
  { name: 'compact', description: 'Compact the conversation', source: 'builtin', firstWord: true },
]
const SESSION: SessionRef = { type: 'run', id: 'r1' }
const NO_FILES = async (): Promise<FileListing> => ({ files: [], truncated: false })

function renderReply({
  commands = COMMANDS,
  heldElsewhere = false,
  list = vi.fn(async (_target: CommandTarget): Promise<CommandListing> => ({ commands, heldElsewhere })),
  files = vi.fn(async (_target: CommandTarget): Promise<FileListing> => ({ files: FILES, truncated: false })),
  onClear,
}: {
  commands?: SlashCommand[]
  heldElsewhere?: boolean
  list?: (target: CommandTarget) => Promise<CommandListing>
  files?: (target: CommandTarget) => Promise<FileListing>
  onClear?: () => void
} = {}) {
  const onReply = vi.fn(async () => {})
  render(
    <CommandList.Provider value={list}>
      <FileList.Provider value={files}>
        <SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply, session: SESSION, ...(onClear ? { onClear } : {}) }} />
      </FileList.Provider>
    </CommandList.Provider>,
  )
  return { list, files, onReply }
}

const FILES = ['README.md', 'src/main/app.ts', 'src/main/ipc.ts', 'src/renderer/App.tsx', 'tests/main/app.test.ts']

const box = () => screen.getByRole('combobox', { name: 'Message' })
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const menu = () => screen.findByRole('listbox', { name: 'Commands' })
const names = () => within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').map((o) => o.querySelector('span > *')?.textContent)
const fileNames = () => within(screen.getByRole('listbox', { name: 'Files' })).getAllByRole('option').map((o) => o.querySelector('span > *')?.textContent)
const files = () => screen.findByRole('listbox', { name: 'Files' })
/** Types `text` with the caret at `caret` (default: its end), as the box reports an edit and a selection move. */
const typeAt = (text: string, caret = text.length) => {
  fireEvent.change(box(), { target: { value: text } })
  const el = box() as HTMLTextAreaElement
  el.setSelectionRange(caret, caret)
  fireEvent.select(el)
}
const caret = () => (box() as HTMLTextAreaElement).selectionStart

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

  it('shows existing commands while plugins refresh and adds new commands under the current filter', async () => {
    const refreshed = deferred<CommandListing>()
    const initial = { commands: COMMANDS, heldElsewhere: false, canRefreshPlugins: true as const }
    const list = vi.fn(async (_target: CommandTarget, refreshPlugins?: boolean) => refreshPlugins ? refreshed.promise : initial)
    renderReply({ list })
    type('/')
    await menu()
    expect(names()).toContain('/compact')
    expect(list).toHaveBeenCalledWith({ session: SESSION }, true)
    type('/linear-workflow')
    const plugin: SlashCommand = { name: 'linear-workflow:linear-check', description: '', source: 'codex' }
    await act(async () => refreshed.resolve({ commands: [...COMMANDS, plugin], heldElsewhere: false }))
    expect(names()).toEqual(['/linear-workflow:linear-check'])
    expect(list).toHaveBeenCalledTimes(2)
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

  it("opens on a slash later in the message, offering skills, not a CLI's built-ins or Orbit's own", async () => {
    const onClear = vi.fn()
    const plugin: SlashCommand = { name: 'superpowers:brainstorming', description: 'Shape an idea', source: 'builtin' }
    const { list, onReply } = renderReply({ onClear, commands: [...COMMANDS, plugin] })
    type('please /')
    await menu()
    expect(list).toHaveBeenCalledWith({ session: SESSION })
    // /compact runs only as the first word; a plugin's skill (Claude Code's `plugin:skill`) is read anywhere.
    expect(names()).toEqual(['/review', '/simplify', '/superpowers:brainstorming'])
    type('/')
    expect(names()).toEqual(['/clear', '/review', '/simplify', '/compact', '/superpowers:brainstorming'])
    type('please /sim')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('please /simplify ')
    expect(caret()).toBe('please /simplify '.length)
    type('please /simplify the diff')
    fireEvent.keyDown(box(), { key: 'Enter' })
    // Not the first word: sent as text, naming no command; Orbit's /clear is never offered or run from here.
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('please /simplify the diff', []))
    expect(onClear).not.toHaveBeenCalled()
  })

  it('completes the word the caret is in, mid-text, keeping what follows and putting the caret after it', async () => {
    renderReply()
    typeAt('run /sim then ship', 'run /sim'.length)
    await menu()
    expect(names()).toEqual(['/simplify'])
    fireEvent.keyDown(box(), { key: 'Tab' })
    expect(box()).toHaveValue('run /simplify then ship')
    expect(caret()).toBe('run /simplify '.length)
    // The caret is out of the word now: no menu.
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
  })

  it('never opens for a path, a slash inside a word, or the caret before the slash', async () => {
    const { list } = renderReply()
    type('see /usr/bin')
    type('and/or')
    await Promise.resolve()
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
    type('fix /review')
    await menu()
    // The caret moved to before the slash: out of the word, so the menu closes.
    typeAt('fix /review', 'fix '.length)
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
  })

  it("with words after the slash word, never offers a row named like Orbit's own, which a send would run on the whole box", async () => {
    const clear: SlashCommand = { name: 'clear', description: 'Clear the conversation', source: 'builtin', firstWord: true }
    const onClear = vi.fn()
    renderReply({ commands: [...COMMANDS, clear], onClear })
    typeAt('/cl explain the failure', '/cl'.length)
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument())
    typeAt('/c explain the failure', '/c'.length)
    await menu()
    expect(names()).toEqual(['/compact'])
  })

  it("later in a message offers a provider's skill named like one of Orbit's: a send runs Orbit's only for a first word", async () => {
    const clearSkill: SlashCommand = { name: 'clear', description: 'A skill named clear', source: 'codex' }
    renderReply({ commands: [...COMMANDS, clearSkill], onClear: vi.fn() })
    type('then /cl')
    await menu()
    expect(names()).toEqual(['/clear'])
  })

  it("offers Orbit's own only when the slash word is the whole message", async () => {
    renderReply({ commands: [], onClear: vi.fn() })
    type('/cl')
    await menu()
    expect(names()).toEqual(['/clear'])
    // More words after it: Orbit's own, which run on the whole box, are not offered.
    typeAt('/cl and more', '/cl'.length)
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument())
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
    const props = (target: CommandTarget) => ({ text: '/clear', setText: vi.fn(), target, orbit: [clear], canSend: true, list, files: NO_FILES })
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
    const props = (text: string, target: CommandTarget) => ({ text, setText: vi.fn(), target, orbit: [clear], canSend: true, list, files: NO_FILES })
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
    const props = (text: string) => ({ text, setText: vi.fn(), target: A, orbit: [clear], canSend: true, list, files: NO_FILES })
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

  it('moves through the same filtered catalog for every arrow key', async () => {
    const filter = vi.spyOn(commandCatalog, 'filterCommands')
    try {
      renderReply()
      type('/')
      const options = within(await menu()).getAllByRole('option')
      filter.mockClear()
      fireEvent.keyDown(box(), { key: 'ArrowDown' })
      expect(box()).toHaveAttribute('aria-activedescendant', options[1]!.id)
      fireEvent.keyDown(box(), { key: 'ArrowUp' })
      expect(box()).toHaveAttribute('aria-activedescendant', options[0]!.id)
      expect(filter).not.toHaveBeenCalled()
      type('/review')
      expect(filter).toHaveBeenCalledTimes(1)
    } finally {
      filter.mockRestore()
    }
  })
})

describe('the @ menu', () => {
  it('normalizes one 20,000-path listing once and preserves ranking on edit and backspace', async () => {
    const paths = Array.from({ length: 20_000 }, (_, i) => {
      if (i < 60) return `sample-composer/app/item-${i}.txt`
      if (i < 120) return `sample-composer/App-${i}.tsx`
      if (i >= 19_940) return `sample-composer/Late-${i}.tsx`
      return `sample-composer/item-${i}.tsx`
    })
    let visits = 0
    const listing = new Proxy(paths, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) visits++
        return Reflect.get(target, key, receiver)
      },
    })
    const target: CommandTarget = { provider: 'claude', folder: '/synthetic/one' }
    const list = vi.fn(async () => ({ commands: [], heldElsewhere: false }))
    const files = vi.fn(async () => ({ files: listing, truncated: false }))
    const props = { text: '@app', setText: vi.fn(), target, orbit: [], canSend: true, list, files }
    const { result, rerender } = renderHook(useSlashMenu, { initialProps: props })
    const names = () => result.current.rows.map((r) => r.name)
    await waitFor(() => expect(names()).toEqual(filterFiles('app', paths)))
    expect(visits).toBe(20_000)

    const cases = ['lat', 'late', 'late-x', 'late-xy', 'late-xyz', 'late-xyzz', 'late', 'app/', 'app']
    const expected = cases.map((query) => filterFiles(query, paths))
    const includes = String.prototype.includes
    let comparisons = 0
    const spy = vi.spyOn(String.prototype, 'includes').mockImplementation(function (this: string, search, pos) {
      if (this.startsWith('sample-composer/') && search === 'late-xyz') comparisons++
      return includes.call(this, search, pos)
    })
    try {
      cases.forEach((query, i) => {
        rerender({ ...props, text: '@' + query })
        expect(names()).toEqual(expected[i])
      })
      expect(comparisons).toBe(20_000)
    } finally {
      spy.mockRestore()
    }
    expect(visits).toBe(20_000)
    expect(files).toHaveBeenCalledOnce()
  })

  it('ignores a retained file action after switching folders while a listing is pending', async () => {
    const target: CommandTarget = { provider: 'claude', folder: '/synthetic/one' }
    const other: CommandTarget = { ...target, folder: '/synthetic/two' }
    const waiting = deferred<FileListing>()
    const files = vi.fn(async (_target: CommandTarget) => waiting.promise)
      .mockResolvedValueOnce({ files: ['old.ts'], truncated: false })
    const list = vi.fn(async () => ({ commands: [], heldElsewhere: false }))
    const setText = vi.fn()
    const props = { text: '@', setText, target, orbit: [], canSend: true, list, files }
    const { result, rerender } = renderHook(useSlashMenu, { initialProps: props })
    await waitFor(() => expect(result.current.activeName).toBe('old.ts'))
    const stale = result.current.onPick
    rerender({ ...props, target: other })
    expect(result.current.rows).toEqual([])
    act(() => stale('old.ts'))
    expect(setText).not.toHaveBeenCalled()
    await act(async () => waiting.resolve({ files: ['new.ts'], truncated: false }))
    expect(result.current.activeName).toBe('new.ts')
    act(() => result.current.onPick('new.ts'))
    expect(setText).toHaveBeenCalledWith('@new.ts ')
    expect(files.mock.calls).toEqual([[target, []], [other, []]])
  })
  it("opens on @ anywhere, lists the folder's files, fetches once per opening, and completes to @path", async () => {
    const { files: list, onReply } = renderReply()
    type('look at @')
    const listbox = await files()
    expect(list).toHaveBeenCalledTimes(1)
    // A reply names no extra folders: main lists the session's own.
    expect(list).toHaveBeenCalledWith({ session: SESSION }, [])
    expect(within(listbox).getAllByRole('option')).toHaveLength(FILES.length)
    // Its name, then the folder it is in.
    expect(within(listbox).getAllByRole('option')[1]).toHaveTextContent('@app.ts')
    expect(within(listbox).getAllByRole('option')[1]).toHaveTextContent('src/main')
    type('look at @app')
    // Names starting with it first, then paths holding it.
    expect(fileNames()).toEqual(['@app.ts', '@App.tsx', '@app.test.ts'])
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('look at @src/main/app.ts ')
    expect(caret()).toBe('look at @src/main/app.ts '.length)
    expect(onReply).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(1)
    type('look at @src/main/app.ts and fix it')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('look at @src/main/app.ts and fix it', []))
  })

  it("shows an extra folder's file with that folder's name and inserts its absolute path", async () => {
    renderReply({ files: vi.fn(async () => ({ files: ['src/app.ts', '/Users/x/notes/todo.md'], truncated: false })) })
    type('see @')
    const listbox = await files()
    const rows = within(listbox).getAllByRole('option')
    expect(rows[0]).toHaveTextContent('src')
    expect(rows[1]).toHaveTextContent('@todo.md')
    expect(rows[1]).toHaveTextContent('notes')
    expect(rows[1]).not.toHaveTextContent('/Users/x')
    type('see @todo')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('see @/Users/x/notes/todo.md ')
  })

  it('names each extra folder on its rows, even when their subfolders share a name', async () => {
    renderReply({ files: vi.fn(async () => ({ files: ['/w/alpha/docs/a.md', '/w/beta/docs/a.md'], truncated: false, roots: ['/w/alpha', '/w/beta'] })) })
    type('see @')
    const rows = within(await files()).getAllByRole('option')
    expect(rows[0]).toHaveTextContent('alpha/docs')
    expect(rows[1]).toHaveTextContent('beta/docs')
  })

  it('quotes a path with a space in it', async () => {
    renderReply({ files: vi.fn(async () => ({ files: ['docs/My Notes.md'], truncated: false })) })
    type('read @notes')
    await files()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(box()).toHaveValue('read @"docs/My Notes.md" ')
    expect(caret()).toBe('read @"docs/My Notes.md" '.length)
  })

  it('matches a folder in the path as typed, slashes included', async () => {
    renderReply()
    typeAt('@main/ip')
    await files()
    expect(fileNames()).toEqual(['@ipc.ts'])
  })

  it('works as the first word, and in a session another app holds', async () => {
    renderReply({ heldElsewhere: true, commands: [] })
    type('@READ')
    await files()
    fireEvent.click(within(screen.getByRole('listbox', { name: 'Files' })).getByRole('option', { name: /README/ }))
    expect(box()).toHaveValue('@README.md ')
  })

  it('says why when the files did not load, under any query, so no match is never mistaken for no file', async () => {
    renderReply({ files: vi.fn(async () => Promise.reject(new Error('No such folder'))) })
    type('@notes')
    expect(await screen.findByRole('alert')).toHaveTextContent('Files did not load: No such folder')
  })

  it('says when the folder had more files than the list holds, matches or none, and says nothing when it did not', async () => {
    const { onReply } = renderReply({ files: vi.fn(async () => ({ files: FILES, truncated: true })) })
    type('@')
    await files()
    expect(screen.getByText('Matches from the first 20,000 files')).toBeInTheDocument()
    type('@zzz')
    expect(screen.getByText('No matches from the first 20,000 files')).toBeInTheDocument()
    // With no row, Enter is a send.
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onReply).toHaveBeenCalledWith('@zzz', []))
  })

  it('lists what exists when an extra folder is gone, and names the gone one under the rows', async () => {
    renderReply({
      files: vi.fn(async () => ({ files: ['README.md', '/w/alpha/a.md'], truncated: false, roots: ['/w/alpha', '/w/gone'], gone: ['/w/gone'] })),
    })
    type('@')
    const rows = within(await files()).getAllByRole('option')
    expect(rows.map((r) => r.querySelector('span > *')?.textContent)).toEqual(['@README.md', '@a.md'])
    expect(screen.getByText('gone is gone: its files are not listed')).toHaveAttribute('title', '/w/gone')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Under a query that matches nothing, it still says so.
    type('@zzz')
    expect(screen.getByText('gone is gone: its files are not listed')).toBeInTheDocument()
  })

  it('names an extra folder that cannot be read under the rows, as it does a gone one', async () => {
    renderReply({
      files: vi.fn(async () => ({ files: ['README.md'], truncated: false, roots: ['/w/locked'], unreadable: ['/w/locked'] })),
    })
    type('@')
    await files()
    expect(screen.getByText('locked could not be read: its files are not listed')).toHaveAttribute('title', '/w/locked')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Under a query that matches nothing, it still says so.
    type('@zzz')
    expect(screen.getByText('locked could not be read: its files are not listed')).toBeInTheDocument()
  })

  it('replying, a change to the extra folders lists the files again at once, not after the ten seconds', async () => {
    const listing = vi.fn(async (_target: CommandTarget): Promise<FileListing> => ({ files: ['README.md'], truncated: false }))
    const onSetExtraFolders = vi.fn(async (folders: string[]) => folders)
    render(
      <FileList.Provider value={listing}>
        <SessionComposer
          mode={{
            kind: 'reply', model: 'claude-opus-5-5', provider: 'claude', folder: '~/work', onReply: vi.fn(async () => {}), session: SESSION, extraFolders: ['/w/a'],
            editFolders: { runFolder: '/w/work', save: onSetExtraFolders, recent: vi.fn(async () => ['/w/b']), choose: vi.fn(async () => null) },
          }}
        />
      </FileList.Provider>,
    )
    type('@')
    await files()
    expect(listing).toHaveBeenCalledTimes(1)
    type('')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add folder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'b' }))
    await waitFor(() => expect(onSetExtraFolders).toHaveBeenCalledWith(['/w/a', '/w/b']))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Extra folders' })).getAllByRole('listitem')).toHaveLength(2))
    type('@')
    await waitFor(() => expect(listing).toHaveBeenCalledTimes(2))
  })

  it('shows no footer for a folder listed whole', async () => {
    renderReply()
    type('@')
    await files()
    expect(screen.queryByText(/from the first/)).not.toBeInTheDocument()
  })

  it('serves one listing again for ten seconds, then lists again; a failed listing is never served again', async () => {
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      let fail = true
      const list = vi.fn(async (): Promise<FileListing> => {
        if (fail) throw new Error('busy')
        return { files: FILES, truncated: false }
      })
      renderReply({ files: list })
      type('@')
      await screen.findByRole('alert')
      fail = false
      type('see')
      type('see @')
      await files()
      expect(list).toHaveBeenCalledTimes(2)
      type('see @src then')
      type('see @src then @')
      await files()
      expect(list).toHaveBeenCalledTimes(2)
      now += 10_001
      type('see @src then @ and')
      type('see @src then @ and @')
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    } finally {
      clock.mockRestore()
    }
  })

  it('lists files where the composer has no command target (a handoff, a fork across providers)', async () => {
    const files = vi.fn(async (): Promise<FileListing> => ({ files: FILES, truncated: false }))
    const list = vi.fn(async (): Promise<CommandListing> => ({ commands: COMMANDS, heldElsewhere: false }))
    const target: CommandTarget = { provider: 'claude', folder: '/w/a' }
    const props = (text: string) => ({ text, setText: vi.fn(), target: null, fileTarget: target, orbit: [], canSend: true, list, files })
    const { result, rerender } = renderHook((p: ReturnType<typeof props>) => useSlashMenu(p), { initialProps: props('/') })
    expect(result.current.open).toBe(false)
    rerender(props('@app'))
    await waitFor(() => expect(result.current.rows.map((r) => r.name)).toEqual(['src/main/app.ts', 'src/renderer/App.tsx', 'tests/main/app.test.ts']))
    expect(files).toHaveBeenCalledWith(target, [])
    expect(list).not.toHaveBeenCalled()
  })

  it('opens no menu in a `!` shell command, whose @ and / are the shell\'s', async () => {
    const onReply = vi.fn(async () => {})
    const onShell = vi.fn(async () => {})
    const files = vi.fn(async (): Promise<FileListing> => ({ files: FILES, truncated: false }))
    const list = vi.fn(async (): Promise<CommandListing> => ({ commands: COMMANDS, heldElsewhere: false }))
    render(
      <CommandList.Provider value={list}>
        <FileList.Provider value={files}>
          <SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '~/work', onReply, onShell, session: SESSION }} />
        </FileList.Provider>
      </CommandList.Provider>,
    )
    type('!git show @')
    type('!ls /')
    await Promise.resolve()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(files).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    type('!git show @')
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(onShell).toHaveBeenCalledWith('git show @'))
  })

  it('Escape closes it, keeping the text', async () => {
    renderReply()
    type('see @src')
    await files()
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Files' })).not.toBeInTheDocument()
    expect(box()).toHaveValue('see @src')
  })
})

describe('triggerAt', () => {
  it('finds the / or @ word around the caret', () => {
    expect(triggerAt('/rev', 4)).toEqual({ kind: '/', start: 0, end: 4, query: 'rev', leading: true })
    expect(triggerAt('  /rev', 6)).toMatchObject({ start: 2, leading: true })
    expect(triggerAt('a /rev b', 5)).toEqual({ kind: '/', start: 2, end: 6, query: 're', leading: false })
    expect(triggerAt('a @src/ma', 9)).toEqual({ kind: '@', start: 2, end: 9, query: 'src/ma', leading: false })
    expect(triggerAt('/usr/bin', 8)).toBeNull()
    expect(triggerAt('a/b', 3)).toBeNull()
    expect(triggerAt('x /rev', 2)).toBeNull()
    expect(triggerAt('plain', 5)).toBeNull()
  })
})

describe('filterFiles', () => {
  it('keeps looking after lower-ranked results fill the menu', () => {
    const dir = Array.from({ length: FILE_ROWS }, (_, i) => `app/file${i}`)
    const names = Array.from({ length: FILE_ROWS + 1 }, (_, i) => `src/App${i}.ts`)
    expect(filterFiles('app', [...dir, 'src/myapp.ts', ...names])).toEqual(names.slice(0, FILE_ROWS))
  })

  it('ranks names starting with the query, then names holding it, then paths, and shows at most FILE_ROWS', () => {
    expect(filterFiles('app', ['a/zapp.ts', 'app/x.ts', 'b/app.ts', 'c/App.tsx'])).toEqual(['b/app.ts', 'c/App.tsx', 'a/zapp.ts', 'app/x.ts'])
    const many = Array.from({ length: FILE_ROWS + 10 }, (_, i) => `f${i}.ts`)
    expect(filterFiles('', many)).toHaveLength(FILE_ROWS)
    expect(filterFiles('f', many)).toHaveLength(FILE_ROWS)
  })
})
