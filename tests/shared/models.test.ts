import { describe, expect, it } from 'vitest'
import { agentLabel, assertEffort, DEFAULT_MODEL, defaultCompareChoice, defaultEffort, effortChangeable, effortLabel, effortsFor, switchableModels } from '../../src/shared/models'
import { everyAgent } from '../../src/shared/agents'
import type { RunOutside } from '../../src/shared/types'

const at = (provider: 'claude' | 'codex' | 'gemini') => ({
  provider,
  model: DEFAULT_MODEL[provider].model,
  effort: defaultEffort(DEFAULT_MODEL[provider].model),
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

describe('efforts', () => {
  it('lists each provider\'s CLI levels for its models, none outside the catalog', () => {
    expect(effortsFor('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(effortsFor('claude-haiku-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(effortsFor('gpt-6.2-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    expect(effortsFor('gemini-4-hydrogen')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(effortsFor('some-other-model')).toEqual([])
  })

  it('defaults to its provider\'s effort; none for Codex, whose own default (config.toml, else the model\'s) then applies', () => {
    expect(defaultEffort('claude-opus-5-5')).toBe('high')
    expect(defaultEffort('gpt-6.2-sol')).toBeNull()
    expect(defaultEffort('gpt-6.2-astra')).toBeNull()
    expect(defaultEffort('gpt-6.1-terra')).toBeNull()
    expect(defaultEffort('gemini-4-hydrogen')).toBe('high')
    expect(defaultEffort('some-other-model')).toBeNull()
  })

  it('names the levels, and passes an unknown one through', () => {
    expect(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(effortLabel)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra'])
    expect(effortLabel('turbo')).toBe('turbo')
  })

  it('labels an agent with its effort and speed, leaving out a null effort', () => {
    expect(agentLabel('claude-opus-5-5', true, 'xhigh')).toBe('Opus 5.5 · Extra high · Fast')
    expect(agentLabel('gpt-6.2-sol', false, 'medium')).toBe('GPT-6.2 Sol · Medium')
    expect(agentLabel('claude-opus-5-5', true)).toBe('Opus 5.5 · Fast')
    expect(agentLabel('claude-opus-5-5', false, null)).toBe('Opus 5.5')
  })

  it('refuses an effort a catalog model does not take; a model outside the catalog keeps the one it was stored with', () => {
    expect(() => assertEffort('gemini-4-hydrogen', 'max')).toThrow('Unknown effort max for gemini-4-hydrogen')
    expect(() => assertEffort('claude-opus-5-5', 'ultra')).toThrow('Unknown effort ultra for claude-opus-5-5')
    expect(() => assertEffort('gpt-6.2-sol', 'ultra')).not.toThrow()
    expect(() => assertEffort('claude-opus-5-5', null)).not.toThrow()
    expect(() => assertEffort('gpt-6.1-sol', 'high')).not.toThrow()
  })

  it('changes mid-session only on an Orbit run on a catalog model', () => {
    expect(effortChangeable({ origin: 'orbit', model: 'gemini-4-hydrogen' })).toBe(true)
    expect(effortChangeable({ origin: 'external', model: 'claude-opus-5-5' })).toBe(false)
    expect(effortChangeable({ origin: 'orbit', model: 'unknown' })).toBe(false)
  })

  it("switchableModels offers a run its own provider's models in picker order, and none it cannot switch", () => {
    const orbit = { origin: 'orbit' as const, outside: null }
    expect(switchableModels({ ...orbit, model: 'claude-opus-5-5' })).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'])
    expect(switchableModels({ ...orbit, model: 'gpt-6.2-astra' })).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'])
    expect(switchableModels({ ...orbit, model: 'gemini-4-hydrogen' })).toEqual(['gemini-4-hydrogen'])
    expect(switchableModels({ ...orbit, model: 'claude-opus-4-1' })).toEqual([])
    expect(switchableModels({ origin: 'external', outside: null, model: 'claude-opus-5-5' })).toEqual([])
    // Continued in another app: taking it back reads the model from that app's record, so no switch is offered.
    const elsewhere = { startedIn: 'cli', driven: false, lastTurn: null } as unknown as RunOutside
    expect(switchableModels({ ...orbit, outside: elsewhere, model: 'claude-opus-5-5' })).toEqual([])
    expect(switchableModels({ ...orbit, outside: { ...elsewhere, driven: true }, model: 'claude-opus-5-5' })).toHaveLength(4)
  })
})
