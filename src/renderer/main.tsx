import '@orbit/design-system/fonts.css'
import '@orbit/design-system/tokens.css'
import '@orbit/design-system/base.css'
import './app.css'
// Last: the dark theme redefines the design system's color tokens and type families.
import './theme.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { loadThemes } from './theme/core/appearance'
import { registerLevels } from './theme/levels'

async function boot() {
  // Fixture data only outside Electron (no preload bridge) and only when asked for; the build drops this branch otherwise.
  if (!window.orbit && import.meta.env.VITE_ORBIT_FIXTURES === '1') {
    const { createFixtureBridge, sampleSeed, withAgentPreview } = await import('./fixtures/goals.fixture')
    // `?agents=choose|none|one|stale` opens on that agent state, for setup and the Settings rows that follow it.
    const seed = withAgentPreview(sampleSeed(), new URLSearchParams(window.location.search).get('agents'))
    window.orbit = createFixtureBridge(seed, { simulate: true })
  }
  // The chosen themes go on before the first paint, so a light theme never flashes the default dark.
  registerLevels()
  if (window.orbit) await loadThemes(window.orbit)
  createRoot(document.getElementById('root') as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void boot()
