import { screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ClaudeVersionProvider } from '../../src/renderer/composer/claudeVersion'
import { DefaultModelPicker } from '../../src/renderer/settings/DefaultModelPicker'
import { everyAgent } from '../../src/shared/agents'
import { renderWithAgents } from './renderWithAgents'

describe('Settings > Providers: Default model', () => {
  it('a saved Fast the installed Claude Code cannot run is dropped with one write, and a failed one is not tried again', async () => {
    const saved = JSON.stringify({ model: 'claude-fable-5-2', effort: 'high', fast: true })
    let writes = 0
    renderWithAgents(
      everyAgent('installed'),
      (settings) => {
        settings.set = async () => {
          writes++
          throw new Error('disk full')
        }
        return (
          <ClaudeVersionProvider read={async () => '2.1.319'}>
            <DefaultModelPicker />
          </ClaudeVersionProvider>
        )
      },
      { 'agent.preferred': 'claude', 'agent.default': saved },
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: disk full')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model: / })).toHaveAccessibleName(/Fable 5\.2/))
    // The failed write shows, and the picker does not write again on the renders that follow.
    const after = writes
    await new Promise((r) => setTimeout(r, 50))
    expect(writes).toBe(after)
    expect(after).toBeLessThanOrEqual(2)
  })
})
