import { describe, expect, it } from 'vitest'
import { DEFAULT_MODEL, defaultCompareChoice } from '../../src/shared/models'
import { everyAgent } from '../../src/shared/agents'

const at = (provider: 'claude' | 'codex' | 'gemini') => ({
  provider,
  model: DEFAULT_MODEL[provider].model,
  effort: DEFAULT_MODEL[provider].effort ?? null,
  fast: false,
})

describe('defaultCompareChoice', () => {
  it('without detection keeps the rule: Codex for a Claude run, else Claude', () => {
    expect(defaultCompareChoice('claude')).toEqual(at('codex'))
    expect(defaultCompareChoice('codex', null)).toEqual(at('claude'))
    expect(defaultCompareChoice('gemini')).toEqual(at('claude'))
  })

  it('picks an installed provider other than the source, Claude then Codex then Gemini', () => {
    expect(defaultCompareChoice('claude', { claude: 'installed', codex: 'missing', gemini: 'installed' })).toEqual(at('gemini'))
    expect(defaultCompareChoice('gemini', everyAgent('installed'))).toEqual(at('claude'))
    expect(defaultCompareChoice('claude', everyAgent('installed'))).toEqual(at('codex'))
    expect(defaultCompareChoice('codex', { claude: 'missing', codex: 'installed', gemini: 'installed' })).toEqual(at('gemini'))
  })

  it('an unknown agent is not picked over an installed one', () => {
    expect(defaultCompareChoice('claude', { claude: 'installed', codex: 'unknown', gemini: 'installed' })).toEqual(at('gemini'))
  })

  it('Claude alone installed: a second opinion on Claude itself, never a missing provider', () => {
    expect(defaultCompareChoice('claude', { claude: 'installed', codex: 'missing', gemini: 'missing' })).toEqual(at('claude'))
    // Even when the source is not the installed one, the pick is the installed one.
    expect(defaultCompareChoice('codex', { claude: 'installed', codex: 'missing', gemini: 'missing' })).toEqual(at('claude'))
  })

  it('with the source installed and the rest unknown or missing, the source; otherwise an unknown before a missing one', () => {
    expect(defaultCompareChoice('claude', { claude: 'installed', codex: 'missing', gemini: 'unknown' })).toEqual(at('claude'))
    expect(defaultCompareChoice('claude', { claude: 'missing', codex: 'missing', gemini: 'unknown' })).toEqual(at('gemini'))
    expect(defaultCompareChoice('gemini', { claude: 'missing', codex: 'unknown', gemini: 'unknown' })).toEqual(at('codex'))
    // Everything missing: the source's own provider rather than the rule's.
    expect(defaultCompareChoice('gemini', everyAgent('missing'))).toEqual(at('gemini'))
  })
})
