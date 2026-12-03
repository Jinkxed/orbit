import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { HostFilter } from '../../src/renderer/board/HostFilter'
import { DefaultAgentPicker } from '../../src/renderer/DefaultAgentPicker'
import { useAgents } from '../../src/renderer/state/useAgents'
import { everyAgent, HIDDEN_KEY } from '../../src/shared/agents'
import { renderWithAgents } from './renderWithAgents'

const ALL = everyAgent('installed')
const hosts = () => within(screen.getByRole('group', { name: 'Filter by host' }))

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

  it('the default agent picker leaves out a hidden provider and follows another installed one', async () => {
    renderWithAgents(ALL, () => <DefaultAgentPicker />, { 'agent.preferred': 'codex', [HIDDEN_KEY]: '["codex"]' })
    const picker = await screen.findByRole('button', { name: /^Default agent:/ })
    expect(picker).toHaveAccessibleName('Default agent: Claude')
    fireEvent.click(picker)
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Claude', 'Gemini'])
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
})
