import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createFixtureBridge } from '../../src/renderer/fixtures/goals.fixture'
import { AgentsProvider, useAgents } from '../../src/renderer/state/useAgents'
import type { DetectedAgents } from '../../src/shared/agents'
import type { OrbitBridge } from '../../src/shared/types'

/** Renders its children once detection has answered, as the shell does. */
function Detected({ children }: { children: ReactNode }) {
  return useAgents().detected ? <>{children}</> : null
}

/** Holds `bridge`'s agent detection until the returned `release()` is called. */
export function holdDetection(bridge: Pick<OrbitBridge, 'agents'>): () => void {
  const detect = bridge.agents.detect
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  bridge.agents.detect = async (fresh) => gate.then(() => detect(fresh))
  return release
}

/**
 * Renders `ui` under an AgentsProvider whose detection finds `agents`, with `settings` stored (a fixture bridge), once
 * detection has answered. `ui` gets the bridge's settings. Kept apart from helpers.ts, which node tests import too.
 */
export function renderWithAgents(agents: DetectedAgents, ui: (settings: OrbitBridge['settings']) => ReactNode, settings: Record<string, string> = {}) {
  const bridge = createFixtureBridge({ settings, agents })
  return render(
    <AgentsProvider bridge={bridge}>
      <Detected>{ui(bridge.settings)}</Detected>
    </AgentsProvider>,
  )
}
