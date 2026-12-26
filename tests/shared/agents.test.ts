import { describe, expect, it } from 'vitest'
import {
  agentFor,
  type DetectedAgents,
  effectiveHidden,
  everyAgent,
  foundMissing,
  installedAgents,
  isHiddenProvider,
  parseAgentDefault,
  parseHidden,
  preferredAgent,
  runnable,
  setupPage,
  setupState,
  wasOnboarded,
  withHidden,
} from '../../src/shared/agents'
import { housekeepingChoice } from '../../src/shared/housekeeping'
import { CLI_PROVIDERS, isCliProvider, PROVIDERS } from '../../src/shared/types'

const d = (claude: DetectedAgents['claude'], codex: DetectedAgents['codex'], gemini: DetectedAgents['gemini']): DetectedAgents => ({
  claude,
  codex,
  gemini,
  copilot: 'missing',
})

describe('parseAgentDefault', () => {
  it('reads a stored default, and nothing from a missing or malformed one', () => {
    expect(parseAgentDefault('{"model":"gpt-6.2-astra","effort":"max","fast":true}')).toEqual({ model: 'gpt-6.2-astra', effort: 'max', fast: true })
    // Effort and speed are optional: none named, standard speed.
    expect(parseAgentDefault('{"model":"claude-opus-5-5"}')).toEqual({ model: 'claude-opus-5-5', effort: null, fast: false })
    expect(parseAgentDefault(null)).toBeNull()
    expect(parseAgentDefault('')).toBeNull()
    expect(parseAgentDefault('not json')).toBeNull()
    expect(parseAgentDefault('["claude-opus-5-5"]')).toBeNull()
    expect(parseAgentDefault('{"model":""}')).toBeNull()
    expect(parseAgentDefault('{"effort":"high"}')).toBeNull()
  })
})

describe('installedAgents', () => {
  it('lists the installed providers in CLI_PROVIDERS order', () => {
    expect(installedAgents(d('missing', 'installed', 'installed'))).toEqual(['codex', 'gemini'])
    expect(installedAgents(d('installed', 'unknown', 'missing'))).toEqual(['claude'])
  })
})

describe('setupState', () => {
  it('is pending before detection', () => {
    expect(setupState(null, null)).toEqual({ kind: 'pending' })
    expect(setupState(null, 'codex')).toEqual({ kind: 'pending' })
  })

  it('is ready on a stored preferred agent that is installed, whatever else is unknown', () => {
    expect(setupState(d('missing', 'installed', 'unknown'), 'codex')).toEqual({ kind: 'ready', agent: 'codex' })
  })

  it('stays ready while the stored preferred agent itself is unknown (a slow shell does not ask again)', () => {
    expect(setupState(d('unknown', 'installed', 'missing'), 'claude')).toEqual({ kind: 'ready', agent: 'claude' })
  })

  it('unknown never auto-picks', () => {
    expect(setupState(d('installed', 'unknown', 'missing'), null)).toEqual({ kind: 'pending' })
    expect(setupState(d('installed', 'unknown', 'missing'), 'gemini')).toEqual({ kind: 'pending' })
  })

  it('never shows none while anything is unknown', () => {
    expect(setupState(d('missing', 'missing', 'unknown'), null)).toEqual({ kind: 'pending' })
  })

  it('auto-picks the one installed agent when the preferred one is unset or missing', () => {
    expect(setupState(d('installed', 'missing', 'missing'), null)).toEqual({ kind: 'auto', agent: 'claude' })
    expect(setupState(d('installed', 'missing', 'missing'), 'gemini')).toEqual({ kind: 'auto', agent: 'claude' })
    expect(setupState(d('missing', 'missing', 'installed'), 'not-a-provider')).toEqual({ kind: 'auto', agent: 'gemini' })
  })

  it('stale preferred with two installed chooses', () => {
    expect(setupState(d('installed', 'installed', 'missing'), 'gemini')).toEqual({
      kind: 'choose',
      installed: ['claude', 'codex'],
      stale: 'gemini',
    })
    expect(setupState(d('installed', 'installed', 'missing'), null)).toEqual({
      kind: 'choose',
      installed: ['claude', 'codex'],
      stale: null,
    })
  })

  it('chooses among the known installed agents even while one is unknown', () => {
    expect(setupState(d('installed', 'installed', 'unknown'), null)).toEqual({
      kind: 'choose',
      installed: ['claude', 'codex'],
      stale: null,
    })
  })

  it('is none when every agent is missing', () => {
    expect(setupState(d('missing', 'missing', 'missing'), null)).toEqual({ kind: 'none' })
    expect(setupState(d('missing', 'missing', 'missing'), 'claude')).toEqual({ kind: 'none' })
  })
})

describe('setupPage', () => {
  const page = (detected: DetectedAgents | null, preferred: string | null, onboarded: boolean) =>
    setupPage(setupState(detected, preferred), detected, onboarded)

  it('before onboarding, shows every first run, offering the installed agents even when setup would decide alone', () => {
    // One installed (setup auto-picks), and that pick stored (ready): still asked.
    expect(page(d('installed', 'missing', 'missing'), null, false)).toEqual({ kind: 'choose', installed: ['claude'], stale: null })
    expect(page(d('installed', 'missing', 'missing'), 'claude', false)).toEqual({ kind: 'choose', installed: ['claude'], stale: null })
    // Another still unknown (setup pending): the installed one is offered.
    expect(page(d('installed', 'unknown', 'missing'), null, false)).toEqual({ kind: 'choose', installed: ['claude'], stale: null })
    expect(page(d('installed', 'installed', 'missing'), null, false)).toEqual({ kind: 'choose', installed: ['claude', 'codex'], stale: null })
    expect(page(everyAgent('missing'), null, false)).toEqual({ kind: 'none' })
  })

  it('before onboarding, waits for detection, and never shows for a detection that found nothing installed and something unknown', () => {
    expect(page(null, null, false)).toBeNull()
    expect(page(everyAgent('unknown'), null, false)).toBeNull()
    expect(page(d('missing', 'unknown', 'missing'), null, false)).toBeNull()
  })

  it("once onboarded, shows only when setup asks, as setupAsking does", () => {
    expect(page(d('installed', 'missing', 'missing'), 'claude', true)).toBeNull()
    expect(page(d('installed', 'missing', 'missing'), null, true)).toBeNull()
    expect(page(d('installed', 'installed', 'missing'), 'gemini', true)).toEqual({ kind: 'choose', installed: ['claude', 'codex'], stale: 'gemini' })
    expect(page(everyAgent('missing'), 'claude', true)).toEqual({ kind: 'none' })
  })
})

describe('wasOnboarded', () => {
  it('is setup finished (the setting stored), or a preferred agent stored by an Orbit from before the setting', () => {
    expect(wasOnboarded(null, null, null)).toBe(false)
    expect(wasOnboarded('1', null, null)).toBe(true)
    expect(wasOnboarded(null, 'codex', null)).toBe(true)
  })

  it('a preferred agent stored while setup is pending (a first run quit before Continue) is not setup finished', () => {
    expect(wasOnboarded(null, 'claude', '1')).toBe(false)
    // Continue: finished, the marker cleared or not.
    expect(wasOnboarded('1', 'claude', '1')).toBe(true)
    expect(wasOnboarded('1', 'claude', '0')).toBe(true)
    expect(wasOnboarded(null, 'claude', '0')).toBe(true)
  })
})

describe('preferredAgent', () => {
  it('keeps a stored provider that is not missing', () => {
    expect(preferredAgent(d('installed', 'installed', 'installed'), 'gemini')).toBe('gemini')
    expect(preferredAgent(d('installed', 'unknown', 'missing'), 'codex')).toBe('codex')
    expect(preferredAgent(null, 'codex')).toBe('codex')
  })

  it('falls to the first installed agent when the stored one is missing or unset', () => {
    expect(preferredAgent(d('missing', 'installed', 'missing'), 'gemini')).toBe('codex')
    expect(preferredAgent(d('missing', 'installed', 'installed'), null)).toBe('codex')
    expect(preferredAgent(d('missing', 'missing', 'installed'), 'bogus')).toBe('gemini')
  })

  it('is claude when nothing is known', () => {
    expect(preferredAgent(null, null)).toBe('claude')
    expect(preferredAgent(everyAgent('unknown'), null)).toBe('claude')
    expect(preferredAgent(everyAgent('missing'), null)).toBe('claude')
  })

  it('with nothing installed, an unknown agent before a missing one (partial detection)', () => {
    expect(preferredAgent(d('missing', 'unknown', 'missing'), null)).toBe('codex')
    expect(preferredAgent(d('missing', 'missing', 'unknown'), 'claude')).toBe('gemini')
    expect(preferredAgent(d('missing', 'unknown', 'unknown'), 'bogus')).toBe('codex')
    // An installed one still comes first.
    expect(preferredAgent(d('unknown', 'missing', 'installed'), null)).toBe('gemini')
  })
})

describe('agentFor', () => {
  it('falls back to the preferred agent when the stored one is missing, naming it stale', () => {
    expect(agentFor('codex', 'claude', d('installed', 'missing', 'installed'))).toEqual({ agent: 'claude', stale: 'codex' })
  })

  it('keeps a stored agent that is unknown or installed', () => {
    expect(agentFor('codex', 'claude', d('installed', 'unknown', 'installed'))).toEqual({ agent: 'codex', stale: null })
    expect(agentFor('codex', 'claude', d('installed', 'installed', 'installed'))).toEqual({ agent: 'codex', stale: null })
    expect(agentFor('codex', 'claude', null)).toEqual({ agent: 'codex', stale: null })
  })

  it('uses the preferred agent when nothing is stored', () => {
    expect(agentFor(null, 'gemini', d('installed', 'missing', 'installed'))).toEqual({ agent: 'gemini', stale: null })
  })

  it('never names the preferred agent stale: there is nothing else to run', () => {
    expect(agentFor('claude', 'claude', everyAgent('missing'))).toEqual({ agent: 'claude', stale: null })
  })
})

describe('runnable', () => {
  it('lists the agents not found missing, plus the current one even when missing', () => {
    expect(runnable(CLI_PROVIDERS, null, d('installed', 'missing', 'unknown'))).toEqual(['claude', 'gemini'])
    expect(runnable(CLI_PROVIDERS, 'codex', d('installed', 'missing', 'unknown'))).toEqual(['claude', 'codex', 'gemini'])
    expect(runnable(CLI_PROVIDERS, 'off', null)).toEqual(['claude', 'codex', 'gemini', 'copilot'])
  })
})

describe('housekeepingChoice', () => {
  it('unset shows and runs the preferred agent', () => {
    expect(housekeepingChoice(null, 'gemini', everyAgent('installed'))).toEqual({ shown: 'gemini', runs: 'gemini', stale: null })
  })

  it("'off' and a value that is not a backend show Off and run nothing", () => {
    expect(housekeepingChoice('off', 'claude', null)).toEqual({ shown: 'off', runs: null, stale: null })
    expect(housekeepingChoice('nonsense', 'claude', null)).toEqual({ shown: 'off', runs: null, stale: null })
  })

  it('a stored backend runs while installed or unknown', () => {
    expect(housekeepingChoice('codex', 'claude', d('installed', 'unknown', 'missing'))).toEqual({ shown: 'codex', runs: 'codex', stale: null })
  })

  it('a stored backend found missing stays shown, runs on the preferred agent, and is named stale', () => {
    expect(housekeepingChoice('codex', 'claude', d('installed', 'missing', 'installed'))).toEqual({ shown: 'codex', runs: 'claude', stale: 'codex' })
  })
})

describe('parseHidden', () => {
  it('reads a JSON array of providers, dropping unknown values and repeats', () => {
    expect(parseHidden('["codex"]')).toEqual(['codex'])
    expect(parseHidden('["gemini","nope",3,"gemini","claude"]')).toEqual(['gemini', 'claude'])
  })

  it('is empty when unset, not JSON or not an array', () => {
    expect(parseHidden(null)).toEqual([])
    expect(parseHidden('nope')).toEqual([])
    expect(parseHidden('{"codex":true}')).toEqual([])
    expect(parseHidden('"codex"')).toEqual([])
  })
})

describe('withHidden', () => {
  it('reads every hidden provider as missing and leaves the rest as detected', () => {
    expect(withHidden(everyAgent('installed'), ['codex'])).toEqual({ claude: 'installed', codex: 'missing', gemini: 'installed', copilot: 'installed' })
    expect(withHidden(d('unknown', 'installed', 'missing'), ['claude', 'gemini'])).toEqual(d('missing', 'installed', 'missing'))
  })

  it('ignores the hidden set when it would leave no installed provider', () => {
    const one = d('installed', 'missing', 'unknown')
    expect(withHidden(one, ['claude'])).toBe(one)
    const two = d('installed', 'installed', 'missing')
    expect(withHidden(two, ['claude', 'codex'])).toBe(two)
    expect(preferredAgent(withHidden(two, ['claude', 'codex']), null)).toBe('claude')
    expect(setupState(withHidden(one, ['claude']), null)).toEqual({ kind: 'pending' })
    // Nothing installed at all: there is nothing hiding could leave, so the detection stands as found.
    const none = everyAgent('missing')
    expect(withHidden(none, ['codex'])).toBe(none)
  })

  it('answers the same detection when nothing is hidden, and null before detection', () => {
    const found = everyAgent('installed')
    expect(withHidden(found, [])).toBe(found)
    expect(withHidden(null, ['codex'])).toBeNull()
  })

  it('lets setup, the preferred agent and pickers treat a hidden provider as not installed', () => {
    const shown = withHidden(everyAgent('installed'), ['codex'])
    expect(preferredAgent(shown, 'codex')).toBe('claude')
    expect(setupState(withHidden(d('installed', 'installed', 'missing'), ['codex']), null)).toEqual({ kind: 'auto', agent: 'claude' })
    expect(runnable(CLI_PROVIDERS, null, shown)).toEqual(['claude', 'gemini', 'copilot'])
  })
})

describe('effectiveHidden', () => {
  it('is the hidden set while hiding it leaves an installed provider', () => {
    expect(effectiveHidden(everyAgent('installed'), ['codex', 'gemini'])).toEqual(['codex', 'gemini'])
    expect(effectiveHidden(d('installed', 'missing', 'installed'), ['codex'])).toEqual(['codex'])
  })

  it('is empty when hiding would leave no installed provider, the same fallback withHidden makes', () => {
    const two = d('installed', 'installed', 'missing')
    expect(effectiveHidden(two, ['claude', 'codex'])).toEqual([])
    expect(withHidden(two, ['claude', 'codex'])).toBe(two)
    expect(effectiveHidden(everyAgent('missing'), ['codex'])).toEqual([])
  })

  it('is the hidden set as stored before detection answers', () => {
    expect(effectiveHidden(null, ['codex'])).toEqual(['codex'])
  })
})

describe('the dot is never an agent CLI', () => {
  it('is a provider, but not an agent CLI', () => {
    expect(PROVIDERS).toContain('dot')
    expect(CLI_PROVIDERS).toEqual(['claude', 'codex', 'gemini', 'copilot'])
    expect(isCliProvider('dot')).toBe(false)
    expect(isCliProvider('codex')).toBe(true)
  })

  it('is never detected: detection covers the four CLIs only', () => {
    expect(everyAgent('installed')).toEqual({ claude: 'installed', codex: 'installed', gemini: 'installed', copilot: 'installed' })
    expect(foundMissing(everyAgent('missing'), 'dot')).toBe(false)
    expect(foundMissing(everyAgent('missing'), 'codex')).toBe(true)
    expect(foundMissing(null, 'codex')).toBe(false)
  })

  it('is never the default agent or a setup choice, even when stored as one', () => {
    expect(preferredAgent(d('missing', 'installed', 'missing'), 'dot')).toBe('codex')
    expect(preferredAgent(null, 'dot')).toBe('claude')
    expect(setupState(d('installed', 'installed', 'missing'), 'dot')).toEqual({ kind: 'choose', installed: ['claude', 'codex'], stale: null })
    expect(setupState(d('missing', 'installed', 'missing'), 'dot')).toEqual({ kind: 'auto', agent: 'codex' })
    expect(setupState(everyAgent('missing'), 'dot')).toEqual({ kind: 'none' })
  })

  it('is never hidden: a stored dot drops from the hidden set', () => {
    expect(parseHidden('["dot","codex"]')).toEqual(['codex'])
    expect(isHiddenProvider(['codex'], 'dot')).toBe(false)
    expect(isHiddenProvider(['codex'], 'codex')).toBe(true)
  })
})

it('requires an explicit replacement for a missing Copilot preference before enabling background work', () => {
  expect(setupState(d('installed', 'missing', 'missing'), 'copilot'))
    .toEqual({ kind: 'choose', stale: 'copilot', installed: ['claude'] })
})
