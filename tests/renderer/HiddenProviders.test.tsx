import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { HostFilter } from '../../src/renderer/board/HostFilter'
import { SessionComposer } from '../../src/renderer/composer/SessionComposer'
import { CommandList } from '../../src/renderer/composer/useSlashMenu'
import { DefaultModelPicker } from '../../src/renderer/settings/DefaultModelPicker'
import { useAgents } from '../../src/renderer/state/useAgents'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import type { CommandListing, CommandTarget } from '../../src/shared/commands'
import type { NewShiftItem, ShiftItem } from '../../src/shared/shifts'
import type { Provider } from '../../src/shared/types'
import { renderWithAgents } from './renderWithAgents'

const ALL = everyAgent('installed')
const hosts = () => within(screen.getByRole('group', { name: 'Filter by host' }))

/** The `/` menu's list for a target: one command named for the provider it is for (a session's is the session's). */
const providerOf = (t: CommandTarget): Provider | 'session' | 'run' => ('provider' in t ? t.provider : 'session' in t ? 'session' : 'run')
const commandList = () =>
  vi.fn(async (t: CommandTarget): Promise<CommandListing> => ({ commands: [{ name: `only-${providerOf(t)}`, description: '', source: 'builtin' }], heldElsewhere: false }))
const typeSlash = async () => fireEvent.change(await screen.findByRole('combobox', { name: 'Message' }), { target: { value: '/' } })
const offered = () => within(screen.getByRole('listbox', { name: 'Commands' })).getAllByRole('option').map((o) => o.textContent ?? '')

/** What useAgents exposes about hiding, as text to read back. */
function Exposed() {
  const { detected, raw, hidden } = useAgents()
  return <output aria-label="exposed">{JSON.stringify({ codex: detected?.codex, rawCodex: raw?.codex, hidden })}</output>
}

describe('hidden providers', () => {
  it('the host filter omits a hidden provider', async () => {
    renderWithAgents(ALL, () => <HostFilter host={null} onChange={() => {}} />, { [HIDDEN_KEY]: '["codex"]' })
    await waitFor(() => expect(hosts().getByRole('button', { name: 'Anthropic only' })).toBeInTheDocument())
    expect(hosts().getByRole('button', { name: 'Google only' })).toBeInTheDocument()
    expect(hosts().queryByRole('button', { name: 'OpenAI only' })).toBeNull()
  })

  it('the host filter keeps a hidden provider while it is the one chosen, so the filter can still be cleared', async () => {
    renderWithAgents(ALL, () => <HostFilter host="codex" onChange={() => {}} />, { [HIDDEN_KEY]: '["codex"]' })
    await waitFor(() => expect(hosts().getByRole('button', { name: 'OpenAI only' })).toBeInTheDocument())
  })

  it('the default model picker leaves out a hidden provider and follows another installed one, its stored default included', async () => {
    const saved = JSON.stringify({ model: 'gpt-6.2-astra', effort: 'max', fast: false })
    renderWithAgents(ALL, () => <DefaultModelPicker />, { 'agent.preferred': 'codex', 'agent.default': saved, [HIDDEN_KEY]: '["codex"]' })
    const picker = await screen.findByRole('button', { name: /^Model: / })
    await waitFor(() => expect(picker).toHaveAccessibleName('Model: Opus 5.5'))
    expect(screen.getByRole('button', { name: /^Effort: / })).toHaveAccessibleName('Effort: High')
    fireEvent.click(picker)
    expect(screen.queryByRole('option', { name: /^GPT/ })).toBeNull()
  })

  it('exposes the raw detection and the hidden set, and follows a change of the setting at once', async () => {
    let settings!: Parameters<Parameters<typeof renderWithAgents>[1]>[0]
    renderWithAgents(ALL, (s) => {
      settings = s
      return (
        <>
          <HostFilter host={null} onChange={() => {}} />
          <Exposed />
        </>
      )
    })
    const exposed = () => JSON.parse(screen.getByRole('status', { name: 'exposed' }).textContent ?? '{}')
    await waitFor(() => expect(exposed()).toEqual({ codex: 'installed', rawCodex: 'installed', hidden: [] }))
    expect(hosts().getByRole('button', { name: 'OpenAI only' })).toBeInTheDocument()
    await act(() => settings.set(HIDDEN_KEY, '["codex"]'))
    await waitFor(() => expect(exposed()).toEqual({ codex: 'missing', rawCodex: 'installed', hidden: ['codex'] }))
    expect(hosts().queryByRole('button', { name: 'OpenAI only' })).toBeNull()
  })

  it("the new-session / menu lists the shown provider's commands: a pick that goes hidden stops offering its provider's", async () => {
    const list = commandList()
    let settings!: Parameters<Parameters<typeof renderWithAgents>[1]>[0]
    renderWithAgents(ALL, (s) => {
      settings = s
      return (
        <CommandList.Provider value={list}>
          <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: s }} />
        </CommandList.Provider>
      )
    })
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: /GPT-6.2 Sol/ }))
    await typeSlash()
    await waitFor(() => expect(offered().some((o) => o.includes('/only-codex'))).toBe(true))
    expect(list).toHaveBeenLastCalledWith({ provider: 'codex', folder: '/Users/me/work' })
    await act(() => settings.set(HIDDEN_KEY, '["codex"]'))
    await waitFor(() => expect(offered().some((o) => o.includes('/only-claude'))).toBe(true))
    expect(offered().some((o) => o.includes('/only-codex'))).toBe(false)
    expect(list).toHaveBeenLastCalledWith({ provider: 'claude', folder: '/Users/me/work' })
  })

  it('a picked model whose provider goes hidden is no pick: Add to a shift leaves the work on the shift model', async () => {
    const add = vi.fn(async (item: NewShiftItem) => ({ ...item, id: 'item-new' }) as unknown as ShiftItem)
    let settings!: Parameters<Parameters<typeof renderWithAgents>[1]>[0]
    renderWithAgents(ALL, (s) => {
      settings = s
      return (
        <SessionComposer
          mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: s, shift: { shifts: { add }, onOpenShifts: () => {} } }}
        />
      )
    })
    fireEvent.click(await screen.findByRole('button', { name: /^Model: / }))
    fireEvent.click(screen.getByRole('option', { name: /GPT-6.2 Sol/ }))
    await act(() => settings.set(HIDDEN_KEY, '["codex"]'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).not.toHaveAccessibleName(/GPT/))
    fireEvent.change(screen.getByRole('combobox', { name: 'Message' }), { target: { value: 'Tidy the export tests' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Add to a shift' }))
    await waitFor(() => expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ task: 'Tidy the export tests', model: null, effort: null })))
  })

  it("a hidden preferred agent's commands are never asked for: a new session starts on a shown provider", async () => {
    const list = commandList()
    renderWithAgents(
      ALL,
      (s) => (
        <CommandList.Provider value={list}>
          <SessionComposer mode={{ kind: 'start', onStart: async () => {}, folders: async () => ['/Users/me/work'], chooseFolder: async () => null, settings: s }} />
        </CommandList.Provider>
      ),
      { 'agent.preferred': 'codex', [HIDDEN_KEY]: '["codex"]' },
    )
    expect(await screen.findByRole('button', { name: /^Model: / })).not.toHaveAccessibleName(/GPT/)
    await typeSlash()
    await waitFor(() => expect(offered().some((o) => o.includes('/only-claude'))).toBe(true))
    expect(list.mock.calls.map(([t]) => providerOf(t))).not.toContain('codex')
  })

  it("an existing run of a hidden provider keeps its own commands: it stays on the board and replies go to it", async () => {
    const list = commandList()
    renderWithAgents(
      ALL,
      () => (
        <CommandList.Provider value={list}>
          <SessionComposer mode={{ kind: 'reply', model: 'gpt-6.2-sol', provider: 'codex', folder: '/Users/me/work', onReply: async () => {}, session: { type: 'run', id: 'r9' } }} />
        </CommandList.Provider>
      ),
      { [HIDDEN_KEY]: '["codex"]' },
    )
    await typeSlash()
    await waitFor(() => expect(offered().some((o) => o.includes('/only-session'))).toBe(true))
    expect(list).toHaveBeenLastCalledWith({ session: { type: 'run', id: 'r9' } })
  })
})
