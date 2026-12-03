import { describe, expect, it } from 'vitest'
import { FOR_YOU_DEFAULTS, FOR_YOU_PROVIDERS, forYouChoice, isForYouProvider } from '../../src/shared/foryou'
import { findModel } from '../../src/shared/models'
import { everyAgent } from '../../src/shared/agents'

const ALL = everyAgent('installed')

const runs = (c: { provider: string; model: string }) => ({ provider: c.provider, model: c.model })

describe('forYouChoice', () => {
  it('unset follows the preferred agent, at its default model', () => {
    expect(runs(forYouChoice({ provider: null, model: null }, 'gemini', null))).toEqual({ provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
    expect(runs(forYouChoice({ provider: null, model: null }, 'codex', null))).toEqual({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
  })

  it('a stored provider wins over the preferred agent', () => {
    expect(runs(forYouChoice({ provider: 'codex', model: null }, 'gemini', null))).toEqual({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
    expect(runs(forYouChoice({ provider: 'gemini', model: null }, 'claude', ALL))).toEqual({ provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
  })

  it('a stored value that is not a provider reads as unset', () => {
    expect(forYouChoice({ provider: 'terra', model: null }, 'gemini', null)).toMatchObject({ provider: 'gemini', shown: { provider: 'gemini' } })
  })

  it("keeps a stored model of the chosen provider, else that provider's default", () => {
    expect(forYouChoice({ provider: 'claude', model: 'claude-sonnet-5-5' }, 'gemini', null).model).toBe('claude-sonnet-5-5')
    // Another provider's model never carries over.
    expect(forYouChoice({ provider: null, model: 'claude-sonnet-5-5' }, 'gemini', null).model).toBe(FOR_YOU_DEFAULTS.gemini.model)
    expect(forYouChoice({ provider: 'codex', model: 'not-a-model' }, 'claude', null).model).toBe(FOR_YOU_DEFAULTS.codex.model)
  })

  it('shows what runs while the stored provider is installed or unknown', () => {
    for (const detected of [ALL, { ...ALL, codex: 'unknown' as const }, null]) {
      expect(forYouChoice({ provider: 'codex', model: 'gpt-6.2-sol' }, 'claude', detected)).toEqual({
        provider: 'codex',
        model: 'gpt-6.2-sol',
        shown: { provider: 'codex', model: 'gpt-6.2-sol' },
        stale: null,
      })
    }
  })

  it('a stored provider found missing runs on the preferred agent at its default, still shown and named stale', () => {
    expect(forYouChoice({ provider: 'codex', model: 'gpt-6.2-sol' }, 'claude', { ...ALL, codex: 'missing' })).toEqual({
      provider: 'claude',
      model: FOR_YOU_DEFAULTS.claude.model,
      shown: { provider: 'codex', model: 'gpt-6.2-sol' },
      stale: 'codex',
    })
  })

  it('a stored provider that is the preferred agent is never stale, even missing', () => {
    expect(forYouChoice({ provider: 'claude', model: null }, 'claude', everyAgent('missing'))).toMatchObject({ provider: 'claude', stale: null })
  })
})

describe('For You providers', () => {
  it('include Gemini, on its catalog model at agy\'s lowest thinking level', () => {
    expect(FOR_YOU_PROVIDERS).toContain('gemini')
    expect(isForYouProvider('gemini')).toBe(true)
    expect(FOR_YOU_DEFAULTS.gemini).toEqual({ model: 'gemini-4-hydrogen', effort: 'low' })
  })

  it('every default model is in the catalog under its provider', () => {
    for (const provider of FOR_YOU_PROVIDERS) expect(findModel(FOR_YOU_DEFAULTS[provider].model)?.provider).toBe(provider)
  })
})
