import '@orbit/design-system/fonts.css'
import '@orbit/design-system/tokens.css'
import '@orbit/design-system/base.css'
import './app.css'
// Last: the dark theme redefines the design system's color tokens and type families.
import './theme.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { trackPointerFocus } from './pointerFocus'
import { showScrollbarsWhileScrolling } from './scrollbars'
import { loadThemes } from './theme/core/appearance'
import { registerLevels } from './theme/levels'

async function boot() {
  // Fixture data only outside Electron (no preload bridge) and only when asked for; the build drops this branch otherwise.
  if (!window.orbit && import.meta.env.VITE_ORBIT_FIXTURES === '1') {
    const { createFixtureBridge, sampleSeed, withAgentPreview, withDotPreview, withHandoffPreview, withOpenRouterPreview, withPhonePreview, withShiftsPreview, withTasksPreview } = await import(
      './fixtures/orbit.fixture'
    )
    const params = new URLSearchParams(window.location.search)
    // `?agents=choose|none|one|first|stale` opens on that agent state, for setup and the Settings rows that follow it;
    // `?agents=tickets` opens Agents Overview with tickets on linked sessions;
    // `?tasks=groups` adds task groups in every state to the Tasks tab, `?tasks=kinds` agent tasks and checks; `?phone=in-use|pair|unavailable` turns remote
    // control on with that phone state, for its lines in Settings > Providers; `?dot=ready|polling|error|none|looking`
    // puts the ChatGPT dot in that state, for the new-session picker and Settings > Experimental, and while found
    // (ready, polling) adds its pinned run, its thread and a confirmation Approve answers; `?dot=asks` is ready with a
    // confirmation answered in ChatGPT instead, `?dot=changed` with one that changed under an answer, `?dot=notsent`
    // with a reply whose post failed (not sent, with Send again); `?handoff=loop` adds a Claude session that handed its
    // work to a Codex side session and back, for the website; `?openrouter=key|shell` gives OpenRouter a key (saved, with
    // spend and an Auto Code session on the board; or the shell's), for its band in Settings > Providers and the pickers.
    // Shifts in every state show unless `?shifts=none`.
    const seed = withShiftsPreview(
      withOpenRouterPreview(
        withHandoffPreview(
          withDotPreview(
            withPhonePreview(withTasksPreview(withAgentPreview(sampleSeed(), params.get('agents')), params.get('tasks')), params.get('phone')),
            params.get('dot'),
          ),
          params.get('handoff'),
        ),
        params.get('openrouter'),
      ),
      params.get('shifts'),
    )
    window.orbit = createFixtureBridge(seed, { simulate: true })
  }
  // The chosen themes go on before the first paint, so a light theme never flashes the default dark.
  registerLevels()
  trackPointerFocus()
  showScrollbarsWhileScrolling()
  if (window.orbit) await loadThemes(window.orbit)
  createRoot(document.getElementById('root') as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void boot()
