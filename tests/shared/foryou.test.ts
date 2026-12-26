import { describe, expect, it } from 'vitest'
import { FOR_YOU_DEFAULTS, FOR_YOU_PROVIDERS, forYouChoice, forYouEffort, isForYouProvider } from '../../src/shared/foryou'
import { findModel, setDiscovered } from '../../src/shared/models'
import { everyAgent } from '../../src/shared/agents'

const ALL = everyAgent('installed')

const runs = (c: { provider: string | null; model: string | null }) => ({ provider: c.provider, model: c.model })

describe('forYouChoice', () => {
  it('unset follows the preferred agent, at its default model', () => {
    expect(runs(forYouChoice({ provider: null, model: null }, 'gemini', null))).toEqual({ provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
    expect(runs(forYouChoice({ provider: null, model: null }, 'codex', null))).toEqual({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
  })

  it('a stored provider wins over the preferred agent', () => {
    expect(runs(forYouChoice({ provider: 'codex', model: null }, 'gemini', null))).toEqual({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
    expect(runs(forYouChoice({ provider: 'gemini', model: null }, 'claude', ALL))).toEqual({ provider: 'gemini', model: FOR_YOU_DEFAULTS.gemini.model })
  })

  it('blocks interactive-only choices and keeps a separate Tasks provider usable', () => {
    const unselected = { provider: null, model: null }
    expect(runs(forYouChoice(unselected, 'copilot', ALL))).toEqual(unselected)
    expect(runs(forYouChoice({ provider: 'copilot', model: null }, 'claude', ALL))).toEqual(unselected)
    expect(runs(forYouChoice({ provider: 'codex', model: null }, 'copilot', { ...ALL, codex: 'missing' }))).toEqual(unselected)
    expect(runs(forYouChoice({ provider: 'codex', model: null }, 'copilot', ALL))).toEqual({ provider: 'codex', model: FOR_YOU_DEFAULTS.codex.model })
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

  it("a stored model its CLI no longer lists (retired) runs and shows as the provider's default", () => {
    setDiscovered({
      codex: [
        { id: 'gpt-6.1-terra', provider: 'codex', label: 'GPT-6.1 Terra', current: true },
        { id: 'gpt-6-sol', provider: 'codex', label: 'GPT-6 Sol', current: false, retired: true },
      ],
    })
    expect(findModel('gpt-6-sol')).toBeDefined()
    const choice = forYouChoice({ provider: 'codex', model: 'gpt-6-sol' }, 'claude', null)
    expect(choice.model).toBe(FOR_YOU_DEFAULTS.codex.model)
    expect(choice.shown.model).toBe(FOR_YOU_DEFAULTS.codex.model)
  })

  it('a Tasks default its CLI no longer lists gives way to the available default, stored model or not', () => {
    // Codex lists Astra alone: Terra (the Tasks default) and Sol (the provider default) are retired.
    setDiscovered({ codex: [{ id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', current: true }] })
    expect(findModel(FOR_YOU_DEFAULTS.codex.model)?.retired).toBe(true)
    expect(forYouChoice({ provider: 'codex', model: null }, 'claude', null)).toMatchObject({ model: 'gpt-6.2-astra', shown: { model: 'gpt-6.2-astra' } })
    expect(forYouChoice({ provider: 'codex', model: 'gpt-6.1-terra' }, 'claude', null).model).toBe('gpt-6.2-astra')
  })
})

describe('Tasks providers', () => {
  it('include Gemini, on its catalog model at agy\'s lowest thinking level', () => {
    expect(FOR_YOU_PROVIDERS).toContain('gemini')
    expect(isForYouProvider('gemini')).toBe(true)
    expect(FOR_YOU_DEFAULTS.gemini).toEqual({ model: 'gemini-4-hydrogen', effort: 'low' })
  })

  it('every default model is in the catalog under its provider', () => {
    for (const provider of FOR_YOU_PROVIDERS) expect(findModel(FOR_YOU_DEFAULTS[provider].model)?.provider).toBe(provider)
  })
})

describe('forYouEffort', () => {
  it("is the provider's Tasks effort when the model takes it, else none", () => {
    expect(forYouEffort('claude', 'claude-haiku-5-5')).toBe('low')
    expect(forYouEffort('gemini', 'gemini-4-hydrogen')).toBe('low')
    expect(forYouEffort('codex', 'gpt-6.1-terra')).toBeNull()
    setDiscovered({ claude: [{ id: 'claude-haiku-4-5-20251001', provider: 'claude', label: 'Haiku 4.5', efforts: [] }] })
    expect(forYouEffort('claude', 'claude-haiku-4-5-20251001')).toBeNull()
  })
})
