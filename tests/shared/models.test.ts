import { beforeEach, describe, expect, it } from 'vitest'
import {
  agentLabel,
  allowedEffort,
  assertEffort,
  availableDefault,
  catalog,
  choiceForModel,
  controllable,
  DEFAULT_MODEL,
  defaultEffort,
  DOT_MODEL,
  effectiveModelVisibility,
  effortChangeable,
  effortLabel,
  effortsFor,
  fastUnavailable,
  findModel,
  listedModels,
  listedRunModels,
  modelKey,
  modelRoute,
  modelShown,
  parseShown,
  pickerRows,
  providerCatalog,
  replacementEffort,
  routeCatalog,
  SEED_CATALOG,
  setDiscovered,
  speedChangeable,
  startingChoice,
  supportsFast,
  switchableModels,
  withModelShown,
  type ModelInfo,
} from '../../src/shared/models'
import { markCurrent } from '../../src/shared/modelFamilies'
import { NO_OPENROUTER, openRouterOffered } from '../../src/shared/openrouter'
import type { CliProvider, Provider, RunOutside } from '../../src/shared/types'

beforeEach(() => setDiscovered({}))

describe('efforts', () => {
  it('lists each provider\'s CLI levels for its models, none outside the catalog', () => {
    expect(effortsFor('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(effortsFor('claude-haiku-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(effortsFor('gpt-6.2-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    expect(effortsFor('gemini-4-hydrogen')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(effortsFor('some-other-model')).toEqual([])
  })

  it("defaults to its provider's effort, Codex's included, so Orbit names one for every new session", () => {
    expect(defaultEffort('claude-opus-5-5')).toBe('high')
    expect(defaultEffort('gpt-6.2-sol')).toBe('high')
    expect(defaultEffort('gpt-6.2-astra')).toBe('high')
    expect(defaultEffort('gpt-6.1-terra')).toBe('high')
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

  it('refuses any effort on a catalog model that takes none, and picks none for it', () => {
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] }]) })
    expect(() => assertEffort('claude-haiku-4-5-20251001', 'high')).toThrow('Unknown effort high for claude-haiku-4-5-20251001')
    expect(() => assertEffort('claude-haiku-4-5-20251001', null)).not.toThrow()
    expect(() => assertEffort('claude-haiku-4-5-20251001', undefined)).not.toThrow()
    // Still lenient outside the catalog.
    expect(() => assertEffort('claude-opus-4-1', 'high')).not.toThrow()
    expect(choiceForModel('claude-haiku-4-5-20251001').effort).toBeNull()
    expect(choiceForModel('claude-haiku-4-5-20251001', false, { effort: 'high' }).effort).toBeNull()
  })

  it('changes mid-session only on a catalog model Orbit drives', () => {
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
    for (const origin of ['orbit', 'external'] as const) {
      const observed = { origin, outside: elsewhere, model: 'claude-opus-5-5' }
      expect(switchableModels(observed)).toEqual([])
      expect(effortChangeable(observed)).toBe(false)
      expect(speedChangeable({ ...observed, fast: true }, false)).toBe(false)
      const driven = { ...observed, outside: { ...elsewhere, driven: true } }
      expect(switchableModels(driven)).toHaveLength(4)
      expect(effortChangeable(driven)).toBe(true)
      expect(speedChangeable(driven, true)).toBe(true)
    }
  })
})

describe('the dot in the catalog', () => {
  it('is one model of its own, with no effort, speed or switch, and never in the picker lists', () => {
    expect(findModel(DOT_MODEL)).toEqual({ id: 'dot', provider: 'dot', label: 'dot' })
    expect(DEFAULT_MODEL.dot).toEqual({ model: 'dot' })
    expect(effortsFor('dot')).toEqual([])
    expect(defaultEffort('dot')).toBeNull()
    expect(supportsFast('dot')).toBe(false)
    expect(choiceForModel('dot')).toEqual({ provider: 'dot', model: 'dot', effort: null, fast: false })
    expect(effortChangeable({ origin: 'orbit', model: 'dot' })).toBe(false)
    expect(controllable({ origin: 'orbit', model: 'dot' })).toBe(false)
    expect(speedChangeable({ origin: 'orbit', model: 'dot', fast: true }, false)).toBe(false)
    expect(switchableModels({ origin: 'orbit', outside: null, model: 'dot' })).toEqual([])
    // The picker's dot row comes from the dot's status, never from the picker's rows, even kept as the chosen model.
    const { top, more } = pickerRows({}, DOT_MODEL)
    expect([...top, ...more]).not.toContain('dot')
    expect(more).toContain('gemini-4-hydrogen')
  })

})

const discovered = (provider: CliProvider, models: (Partial<ModelInfo> & { id: string })[]): ModelInfo[] =>
  markCurrent(provider, models.map((m) => ({ provider, label: m.id, ...m })))

/** Codex's model/list as probed on 2026-12-07, its hidden entries passed in as not current. */
const CODEX = () =>
  discovered('codex', [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-reserve', current: false },
    { id: 'gpt-6.1-sol' },
    { id: 'gpt-6-astra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { id: 'gpt-5.6-luna' },
    { id: 'codex-auto-review', current: false },
  ])

describe('live catalog', () => {
  it('seed only: with nothing discovered, the built-in list, every model current', () => {
    expect(catalog()).toEqual(SEED_CATALOG)
    expect(providerCatalog('gemini').map((m) => m.id)).toEqual(['gemini-4-hydrogen'])
    expect(pickerRows({}).top).toEqual(['claude-opus-5-5', 'gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(pickerRows({}).more).toEqual(['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.1-terra', 'gemini-4-hydrogen', 'copilot-default'])
  })

  it('shows a discovered current model under More, and an older one only when checked', () => {
    setDiscovered({ codex: CODEX() })
    const { top, more } = pickerRows({})
    expect(more).toContain('gpt-6-luna')
    expect([...top, ...more]).not.toContain('gpt-6-sol')
    expect(pickerRows({ 'gpt-6-sol': true }).more).toContain('gpt-6-sol')
    expect(pickerRows({ 'gpt-6-sol': false }).more).not.toContain('gpt-6-sol')
    // Entries Codex hides never show unless checked.
    expect(more).not.toContain('codex-auto-review')
    expect(more).not.toContain('gpt-reserve')
  })

  it('unchecking a current model takes it out', () => {
    expect(pickerRows({ 'claude-haiku-5-5': false }).more).not.toContain('claude-haiku-5-5')
    expect(pickerRows({ 'claude-opus-5-5': false }).top).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
  })

  it('always lists the model passed as keep, shown or not', () => {
    setDiscovered({ codex: CODEX() })
    expect(pickerRows({}, 'gpt-6-sol').more).toContain('gpt-6-sol')
    expect(pickerRows({ 'claude-opus-5-5': false }, 'claude-opus-5-5').top[0]).toBe('claude-opus-5-5')
  })

  it('run model always switchable: a run on an older, unchecked model still lists it', () => {
    setDiscovered({ codex: CODEX() })
    expect(findModel('gpt-6-sol')?.current).toBe(false)
    const models = switchableModels({ origin: 'orbit', outside: null, model: 'gpt-6-sol' })
    expect(models).toContain('gpt-6-sol')
    expect(models).toContain('gpt-6-luna')
    expect(models.every((id) => findModel(id)?.provider === 'codex')).toBe(true)
    // Validity, not the checklist: every Codex model in the catalog, older and hidden ones too, in picker order.
    expect(switchableModels({ origin: 'orbit', outside: null, model: 'gpt-6.2-sol' })).toEqual([
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna',
      'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-reserve', 'gpt-5.6-luna', 'codex-auto-review',
    ])
  })

  it('listedModels: the shown models of a provider, in its order, and the kept one whether shown or not', () => {
    setDiscovered({ codex: CODEX() })
    expect(listedModels('codex', {})).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'].map((id) => findModel(id)))
    expect(listedModels('codex', { 'gpt-6-sol': true, 'gpt-6.1-terra': false }).map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna', 'gpt-6-sol'])
    expect(listedModels('codex', {}, 'gpt-6-astra').map((m) => m.id)).toContain('gpt-6-astra')
    expect(listedModels('gemini', {}, 'gpt-6-astra').map((m) => m.id)).toEqual(['gemini-4-hydrogen'])
  })

  it('a run on a model that takes no effort keeps its model switch and speed; only its effort is fixed', () => {
    setDiscovered({
      claude: discovered('claude', [
        { id: 'claude-opus-5-5', label: 'Opus 5.5', fast: true },
        { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] },
        { id: 'claude-tiny-1', label: 'Tiny 1', efforts: [], fast: true },
      ]),
    })
    const haiku = { origin: 'orbit' as const, outside: null, model: 'claude-haiku-4-5-20251001' }
    expect(controllable(haiku)).toBe(true)
    expect(effortChangeable(haiku)).toBe(false)
    expect(switchableModels(haiku)).toContain('claude-opus-5-5')
    expect(switchableModels(haiku)).toContain('claude-haiku-4-5-20251001')
    expect(speedChangeable({ origin: 'orbit', model: 'claude-tiny-1' })).toBe(true)
    expect(controllable({ origin: 'external', model: 'claude-haiku-4-5-20251001' })).toBe(false)
    expect(controllable({ origin: 'orbit', model: 'claude-opus-4-1' })).toBe(false)
  })

  it("a seed id its provider's discovery leaves out still resolves, retired, and is never offered", () => {
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }]) })
    expect(findModel('claude-sonnet-5-5')).toMatchObject({ id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', current: false, retired: true })
    expect(findModel('claude-opus-5-5')?.retired).toBeUndefined()
    // Not even checked in Settings: a fresh install never offers a built-in model the account's CLI did not list.
    expect(listedModels('claude', { 'claude-sonnet-5-5': true }).map((m) => m.id)).toEqual(['claude-opus-5-5'])
    const rows = pickerRows({ 'claude-sonnet-5-5': true })
    expect([...rows.top, ...rows.more]).not.toContain('claude-sonnet-5-5')
    // Another provider's seed, not discovered, is untouched.
    expect(findModel('gpt-6.2-sol')?.current).toBeUndefined()
    expect(findModel('gpt-6.2-sol')?.retired).toBeUndefined()
    expect(listedModels('codex', {}).map((m) => m.id)).toContain('gpt-6.2-astra')
  })

  it('a discovered entry replaces the seed one, keeping the Claude Code version fast mode needs', () => {
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-fable-5-2', label: 'Fable 5.2 (new)', fast: true }]) })
    expect(findModel('claude-fable-5-2')).toMatchObject({ label: 'Fable 5.2 (new)', fast: true, fastSince: '2.1.321', current: true })
    expect(catalog().filter((m) => m.id === 'claude-fable-5-2')).toHaveLength(1)
    // A discovered entry without fast mode has none, whatever the seed said.
    setDiscovered({ codex: discovered('codex', [{ id: 'gpt-6.2-sol' }]) })
    expect(supportsFast('gpt-6.2-sol')).toBe(false)
  })

  it('a model whose fast mode needs a newer Claude Code, listed without it, keeps the version it needs but not fast mode', () => {
    // Claude Code 2.1.319 lists Fable 5.2 without fast mode: it needs 2.1.321, and the picker says so (fastUnavailable).
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-fable-5-2', label: 'Fable 5.2' }]) })
    expect(findModel('claude-fable-5-2')).toMatchObject({ fastSince: '2.1.321' })
    expect(supportsFast('claude-fable-5-2')).toBe(false)
    expect(fastUnavailable('claude-fable-5-2', '2.1.319')).toBe('2.1.321')
    // A Claude Code at that version that still reports none: no fast mode, and nothing to update to.
    expect(fastUnavailable('claude-fable-5-2', '2.1.321')).toBeNull()
    // One that reports it offers it.
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-fable-5-2', label: 'Fable 5.2', fast: true }]) })
    expect(supportsFast('claude-fable-5-2')).toBe(true)
    expect(fastUnavailable('claude-fable-5-2', '2.1.321')).toBeNull()
  })

  it("lists a provider's models current first, then by family, newest first", () => {
    setDiscovered({ codex: CODEX() })
    expect(providerCatalog('codex').map((m) => m.id)).toEqual([
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna',
      'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-astra', 'gpt-reserve', 'gpt-5.6-luna', 'codex-auto-review',
    ])
  })

  it("effortsFor returns a discovered model's own efforts when set, else its provider's", () => {
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-haiku-5-5', efforts: ['low', 'medium', 'high'] }, { id: 'claude-opus-5-5' }]) })
    expect(effortsFor('claude-haiku-5-5')).toEqual(['low', 'medium', 'high'])
    expect(effortsFor('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it("a model whose own efforts lack its provider's default starts at one it takes, named: the CLI's default, else medium, else its lowest", () => {
    setDiscovered({
      claude: discovered('claude', [{ id: 'claude-haiku-5-5', efforts: ['low', 'medium'] }, { id: 'claude-opus-5-5' }]),
      codex: discovered('codex', [
        { id: 'gpt-6.2-luna', efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh' },
        { id: 'gpt-6.2-astra', efforts: ['minimal', 'low'] },
      ]),
    })
    expect(defaultEffort('claude-haiku-5-5')).toBe('medium')
    expect(choiceForModel('claude-haiku-5-5').effort).toBe('medium')
    expect(defaultEffort('gpt-6.2-luna')).toBe('xhigh')
    expect(defaultEffort('gpt-6.2-astra')).toBe('minimal')
    expect(defaultEffort('claude-opus-5-5')).toBe('high')
  })

  it("a new version takes its family's top slot", () => {
    setDiscovered({ claude: discovered('claude', [{ id: 'claude-opus-6', label: 'Opus 6' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }]) })
    expect(findModel('claude-opus-5-5')?.current).toBe(false)
    expect(pickerRows({}).top[0]).toBe('claude-opus-6')
    expect(pickerRows({}).more).not.toContain('claude-opus-5-5')
  })

  it('discovery never touches the dot: it keeps its one built-in entry, outside every picker row and checklist', () => {
    setDiscovered({ codex: CODEX(), claude: discovered('claude', [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }]) })
    expect(findModel(DOT_MODEL)).toEqual({ id: 'dot', provider: 'dot', label: 'dot' })
    expect(providerCatalog('dot')).toEqual([findModel(DOT_MODEL)])
    const { top, more } = pickerRows({ dot: true }, DOT_MODEL)
    expect([...top, ...more]).not.toContain('dot')
    expect(availableDefault('dot')).toBe(DOT_MODEL)
    expect(switchableModels({ origin: 'orbit', outside: null, model: DOT_MODEL })).toEqual([])
  })

  it('setDiscovered replaces what was discovered before', () => {
    setDiscovered({ codex: CODEX() })
    setDiscovered({})
    expect(findModel('gpt-6-luna')).toBeUndefined()
    expect(catalog()).toEqual(SEED_CATALOG)
  })
})

describe('shown overrides', () => {
  it('parses the setting, dropping bad JSON and non-boolean values', () => {
    expect(parseShown(null)).toEqual({})
    expect(parseShown('not json')).toEqual({})
    expect(parseShown('[true]')).toEqual({})
    expect(parseShown('null')).toEqual({})
    expect(parseShown('{"a":true,"b":"x"}')).toEqual({ a: true })
    expect(parseShown('{"a":false}')).toEqual({ a: false })
  })

  it('an override wins; without one a model shows when current', () => {
    const opus = findModel('claude-opus-5-5')!
    expect(modelShown(opus, {})).toBe(true)
    expect(modelShown(opus, { 'claude-opus-5-5': false })).toBe(false)
    expect(modelShown({ ...opus, current: false }, {})).toBe(false)
    expect(modelShown({ ...opus, current: false }, { 'claude-opus-5-5': true })).toBe(true)
    // An inherited property name is not an override.
    expect(modelShown({ ...opus, id: 'constructor' }, {})).toBe(true)
  })

  it('an override for an id no longer in the catalog is ignored', () => {
    expect(pickerRows({ 'claude-opus-1': true })).toEqual(pickerRows({}))
  })
})

describe("a model's own default effort", () => {
  /** Codex as model/list reports it: Sol takes ultra, Luna does not and defaults to medium, Astra as `astra` says. */
  const codexWith = (astra: Partial<ModelInfo>) =>
    setDiscovered({
      codex: discovered('codex', [
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', fast: true, defaultEffort: 'high' },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', ...astra },
        { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
      ]),
    })

  it("a switch whose carried effort the new model does not take goes to that model's own default, named", () => {
    codexWith({ efforts: ['low', 'medium', 'high'], defaultEffort: 'high' })
    const luna = choiceForModel('gpt-6-luna', false, { effort: 'ultra' })
    expect(luna.effort).toBe('medium')
    // Astra takes medium: it carries.
    expect(choiceForModel('gpt-6.2-astra', false, luna).effort).toBe('medium')
    // An Astra that does not take medium goes to its own default.
    codexWith({ efforts: ['low', 'high'], defaultEffort: 'high' })
    expect(choiceForModel('gpt-6.2-astra', false, luna).effort).toBe('high')
  })

  it("without a default of its own, the provider's (defaultEffort), else one it takes; a carried one the model takes stays", () => {
    codexWith({ efforts: ['low', 'medium'] })
    expect(choiceForModel('gpt-6.2-astra', false, { effort: 'ultra' }).effort).toBe('medium')
    // A choice naming none, or a fresh pick, starts at Codex's default.
    expect(choiceForModel('gpt-6-luna', false, { effort: null }).effort).toBe('high')
    expect(choiceForModel('gpt-6-luna').effort).toBe('high')
    // Another provider's effort carries too, when the model takes it.
    expect(choiceForModel('gpt-6-luna', false, { effort: 'max' }).effort).toBe('max')
  })

  it('a stored effort the model no longer takes goes to its own default (allowedEffort)', () => {
    codexWith({})
    expect(allowedEffort('gpt-6-luna', 'ultra')).toBe('medium')
    expect(allowedEffort('gpt-6-luna', 'high')).toBe('high')
    expect(allowedEffort('gpt-6-luna', null)).toBeNull()
  })

  it('a default the model does not take is never named', () => {
    setDiscovered({ codex: discovered('codex', [{ id: 'gpt-6-luna', efforts: ['low', 'medium'], defaultEffort: 'ultra' }]) })
    expect(choiceForModel('gpt-6-luna', false, { effort: 'max' }).effort).toBe('medium')
  })

  it('a model that lists efforts never gets none in place of one it does not take (replacementEffort)', () => {
    setDiscovered({
      codex: discovered('codex', [
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
        // A saved Luna: efforts but no default of its own, nor Codex's (high).
        { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'xhigh', 'max'] },
        { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'xhigh'] },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: [] },
      ]),
      claude: discovered('claude', [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5', efforts: ['low', 'medium', 'high'] }]),
    })
    expect(replacementEffort('gpt-6-luna')).toBe('medium')
    expect(choiceForModel('gpt-6-luna', false, { effort: 'ultra' }).effort).toBe('medium')
    expect(allowedEffort('gpt-6-luna', 'ultra')).toBe('medium')
    // No medium: its lowest.
    expect(replacementEffort('gpt-6.2-astra')).toBe('low')
    // The provider's default when listed (Claude's high), ahead of medium.
    expect(replacementEffort('claude-haiku-5-5')).toBe('high')
    // None only on a model that takes no effort.
    expect(replacementEffort('gpt-6.1-terra')).toBeNull()
  })
})

describe('availableDefault', () => {
  it("is the provider's default model unless retired, then its first current model, else the default all the same", () => {
    expect(availableDefault('codex')).toBe(DEFAULT_MODEL.codex.model)
    // Sol's CLI no longer lists it: the first current Codex model in catalog order.
    setDiscovered({ codex: discovered('codex', [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }, { id: 'gpt-6-luna', label: 'GPT-6 Luna' }]) })
    expect(findModel('gpt-6.2-sol')?.retired).toBe(true)
    expect(availableDefault('codex')).toBe('gpt-6.2-astra')
    expect(availableDefault('claude')).toBe(DEFAULT_MODEL.claude.model)
    // Nothing current to go to: the default stands.
    setDiscovered({ codex: [] })
    expect(availableDefault('codex')).toBe(DEFAULT_MODEL.codex.model)
  })
})

describe('Fast off', () => {
  it('a fast run can always turn Fast off, even on a model that no longer offers it; turning it on still needs it', () => {
    setDiscovered({ codex: discovered('codex', [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }]) })
    const run = { origin: 'orbit' as const, model: 'gpt-6.2-sol' }
    expect(speedChangeable({ ...run, fast: true }, false)).toBe(true)
    expect(speedChangeable({ ...run, fast: true }, true)).toBe(false)
    expect(speedChangeable({ ...run, fast: false }, false)).toBe(false)
    expect(speedChangeable({ ...run, fast: false }, true)).toBe(false)
    // Never on a run Orbit does not control.
    expect(speedChangeable({ origin: 'external', model: 'gpt-6.2-sol', fast: true }, false)).toBe(false)
  })
})

describe('retired models', () => {
  const withRetired = () =>
    setDiscovered({
      codex: [
        ...discovered('codex', [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }, { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }]),
        { id: 'gpt-6-sol', provider: 'codex', label: 'GPT-6 Sol', current: false, retired: true },
      ],
    })

  it('never listed, checked or not, but still resolving', () => {
    withRetired()
    expect(findModel('gpt-6-sol')).toMatchObject({ label: 'GPT-6 Sol', retired: true })
    expect(listedModels('codex', { 'gpt-6-sol': true }).map((m) => m.id)).not.toContain('gpt-6-sol')
    const rows = pickerRows({ 'gpt-6-sol': true })
    expect([...rows.top, ...rows.more]).not.toContain('gpt-6-sol')
    expect(modelShown(findModel('gpt-6-sol')!, { 'gpt-6-sol': true })).toBe(false)
  })

  it("a run's own retired model lists for that run alone", () => {
    withRetired()
    expect(listedModels('codex', {}, 'gpt-6-sol').map((m) => m.id)).toContain('gpt-6-sol')
    expect(pickerRows({}, 'gpt-6-sol').more).toContain('gpt-6-sol')
    expect(pickerRows({}).more).not.toContain('gpt-6-sol')
    // A run on it may keep it, and no other run may switch to it.
    expect(switchableModels({ origin: 'orbit', outside: null, model: 'gpt-6-sol' })).toContain('gpt-6-sol')
    expect(switchableModels({ origin: 'orbit', outside: null, model: 'gpt-6.2-sol' })).not.toContain('gpt-6-sol')
  })
})


describe('Claude models offered through Gemini', () => {
  const id = 'claude-opus-5-5'
  const cloud: ModelInfo = { id, provider: 'gemini', label: 'Claude Opus 5.5', efforts: ['high', 'max'] }
  const cloudKey = modelKey(id, 'gemini')

  it('offers the cloud model when the local CLI is missing while respecting hidden routes', () => {
    setDiscovered({ claude: [], gemini: [cloud] })
    expect(effectiveModelVisibility({}, true, false)).toEqual({ [cloudKey]: true })
    expect(effectiveModelVisibility({ [cloudKey]: false }, true, false)).toEqual({ [cloudKey]: false })
    expect(effectiveModelVisibility({}, false, false, id)).toEqual({ [cloudKey]: true })
  })

  const opusRows = (shown: Record<string, boolean>, keep?: string) => {
    const { top, more } = pickerRows(shown, keep)
    return [...top, ...more].filter((key) => key === id || key === cloudKey)
  }

  it('preserves the selected route when discovery adds, removes or restores the other route', () => {
    setDiscovered({ claude: [], gemini: [cloud] })
    const useGemini = withModelShown({}, cloudKey, true)
    setDiscovered({ gemini: [cloud] })
    expect(opusRows(useGemini)).toEqual([cloudKey])

    setDiscovered({ gemini: [] })
    expect(opusRows(useGemini)).toEqual([id])
    const useClaude = withModelShown(useGemini, id, true)
    setDiscovered({ gemini: [cloud] })
    expect(opusRows(useClaude)).toEqual([id])
  })

  it('keeps the effective choice visible when the checked route cannot be used', () => {
    setDiscovered({ gemini: [cloud] })
    const useGemini = withModelShown({}, cloudKey, true)
    expect(opusRows(useGemini, id)).toEqual([id])
    expect(opusRows(useGemini, cloudKey)).toEqual([cloudKey])
  })

  it('can toggle a native alias with no Gemini counterpart', () => {
    const alias: ModelInfo = { id: 'opus', provider: 'claude', label: 'Opus' }
    setDiscovered({ claude: [alias] })
    const hidden = withModelShown({}, alias.id, false)
    expect(modelShown(alias, hidden)).toBe(false)
    expect(modelShown(alias, withModelShown(hidden, alias.id, true))).toBe(true)
  })

  it('preserves a legacy Gemini Max default and resolves its retired model for existing sessions', () => {
    const legacy = { ...cloud, id: id + '-max' }
    setDiscovered({ gemini: [legacy] })
    expect(startingChoice('gemini', { model: legacy.id, effort: 'high', fast: false })).toEqual({
      provider: 'gemini', model: id, effort: 'max', fast: false,
    })

    setDiscovered({ claude: [], gemini: [legacy] })
    expect(opusRows({ [id]: false, [legacy.id]: true })).toEqual([cloudKey])

    setDiscovered({ gemini: [{ ...legacy, retired: true }] })
    expect(findModel(legacy.id, 'gemini')).toMatchObject({ id, retired: true })
    const run = { provider: 'gemini', model: legacy.id, origin: 'orbit', outside: null } as const
    expect(listedRunModels(run, { [cloudKey]: false }).map(m => m.id)).toContain(id)
    expect(opusRows({})).toEqual([id])
  })

  it('reads the original raw model ID in a saved Gemini default', () => {
    setDiscovered({ gemini: [cloud] })
    expect(startingChoice('gemini', { model: id, effort: 'max', fast: false })).toEqual({
      provider: 'gemini', model: id, effort: 'max', fast: false,
    })
  })
})

describe('OpenRouter models', () => {
  const orbit = { origin: 'orbit' as const, outside: null }

  it("lists Auto Code then Auto on its route, and keeps them out of Codex's own catalog", () => {
    expect(routeCatalog('openrouter').map((m) => [m.id, m.provider, m.route])).toEqual([
      ['openrouter/auto-code', 'codex', 'openrouter'],
      ['openrouter/auto', 'codex', 'openrouter'],
    ])
    const codex = providerCatalog('codex').map((m) => m.id)
    expect(codex).toContain('gpt-6.2-sol')
    expect(codex.filter((id) => id.startsWith('openrouter/'))).toEqual([])
  })

  it("keeps its models as seeded when Codex's models are discovered, still off Codex's own catalog", () => {
    setDiscovered({ codex: CODEX() })
    expect(routeCatalog('openrouter').map((m) => m.id)).toEqual(['openrouter/auto-code', 'openrouter/auto'])
    expect(routeCatalog('openrouter').every((m) => !m.retired)).toBe(true)
    expect(providerCatalog('codex').some((m) => m.route)).toBe(false)
    expect(availableDefault('codex')).toBe('gpt-6.2-sol')
  })

  it("modelRoute reads a catalog model's route, an unknown openrouter/ id as OpenRouter's, and nothing else", () => {
    expect(modelRoute('openrouter/auto-code')).toBe('openrouter')
    expect(modelRoute('openrouter/auto', 'codex')).toBe('openrouter')
    // A usage record's id outside the catalog still bills OpenRouter, by its prefix.
    expect(findModel('openrouter/x')).toBeUndefined()
    expect(modelRoute('openrouter/x')).toBe('openrouter')
    expect(modelRoute('gpt-6.2-sol', 'codex')).toBeUndefined()
    expect(modelRoute('claude-opus-5-5')).toBeUndefined()
    expect(modelRoute('some-unknown-model')).toBeUndefined()
    expect(modelRoute(null)).toBeUndefined()
    expect(modelRoute(undefined)).toBeUndefined()
  })

  it('pickerRows lists its models apart from top and More, by the checklist, keeping the chosen one', () => {
    const rows = pickerRows({})
    expect(rows.openrouter).toEqual(['openrouter/auto-code', 'openrouter/auto'])
    expect([...rows.top, ...rows.more].filter((id) => id.startsWith('openrouter/'))).toEqual([])
    expect(pickerRows({ 'openrouter/auto': false }).openrouter).toEqual(['openrouter/auto-code'])
    expect(pickerRows({ 'openrouter/auto': false }, 'openrouter/auto').openrouter).toEqual(['openrouter/auto-code', 'openrouter/auto'])
  })

  it("switchableModels keeps a routed run on OpenRouter's models and a plain Codex run off them", () => {
    expect(switchableModels({ ...orbit, provider: 'codex', model: 'openrouter/auto-code' })).toEqual(['openrouter/auto-code', 'openrouter/auto'])
    expect(switchableModels({ ...orbit, provider: 'codex', model: 'openrouter/auto' })).toEqual(['openrouter/auto-code', 'openrouter/auto'])
    const plain = switchableModels({ ...orbit, provider: 'codex', model: 'gpt-6.2-sol' })
    expect(plain).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'])
    expect(plain.filter((id) => id.startsWith('openrouter/'))).toEqual([])
    // Another app's session on a routed model is not Orbit's to switch.
    expect(switchableModels({ origin: 'external', outside: null, provider: 'codex', model: 'openrouter/auto' })).toEqual([])
  })

  it('openRouterOffered needs a key and Show on', () => {
    expect(openRouterOffered(null, false)).toBe(false)
    expect(openRouterOffered(NO_OPENROUTER, false)).toBe(false)
    expect(openRouterOffered({ ...NO_OPENROUTER, source: 'keychain' }, true)).toBe(false)
    expect(openRouterOffered({ ...NO_OPENROUTER, source: 'keychain' }, false)).toBe(true)
    expect(openRouterOffered({ ...NO_OPENROUTER, source: 'shell' }, false)).toBe(true)
  })
})
