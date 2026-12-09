import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAgyModels, parseClaudeModels, parseCodexModels } from '../../../src/main/models/parse'
import type { Model } from '../../../src/main/providers/codex/protocol/v2/Model'
import type { ModelInfo } from '../../../src/shared/models'

const fixture = (name: string) => readFileSync(join(__dirname, '../../fixtures/models', name), 'utf8')
/** The models array of Claude Code's initialize answer, as captured from 2.1.319. */
const claudeModels = (): unknown => (JSON.parse(fixture('claude-initialize.json')) as { response: { response: { models: unknown } } }).response.response.models
const codexModels = (): Model[] => (JSON.parse(fixture('codex-model-list.json')) as { data: Model[] }).data

const ids = (models: ModelInfo[]) => models.map((m) => m.id)
const current = (models: ModelInfo[]) => models.filter((m) => m.current).map((m) => m.id)
const byId = (models: ModelInfo[], id: string) => models.find((m) => m.id === id)

describe('parseClaudeModels', () => {
  it('gives one entry per resolved model, aliases merged into it and the default entry dropped', () => {
    expect(ids(parseClaudeModels(claudeModels()))).toEqual([
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-haiku-5-5',
      'claude-haiku-4-5-20251001',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
    ])
  })

  it('marks the newest of each family current, Fable 5.2 over the 5.1 its alias resolves to', () => {
    expect(current(parseClaudeModels(claudeModels())).sort()).toEqual(['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'])
  })

  it('reads fast mode, labels and effort levels as the CLI reports them', () => {
    const models = parseClaudeModels(claudeModels())
    expect(byId(models, 'claude-opus-5-5')).toEqual({
      id: 'claude-opus-5-5',
      provider: 'claude',
      label: 'Opus 5.5',
      fast: true,
      current: true,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
    expect(models.filter((m) => m.fast).map((m) => m.id)).toEqual(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8'])
    expect(byId(models, 'claude-opus-4-6')!.efforts).toEqual(['low', 'medium', 'high', 'max'])
    // Haiku 4.5 leaves supportsEffort out where the others say true: it takes no effort.
    expect(byId(models, 'claude-haiku-4-5-20251001')!.efforts).toEqual([])
    expect(byId(models, 'claude-haiku-4-5-20251001')!.label).toBe('Haiku 4.5')
  })

  it('gives a model that takes no effort none, and a full id its own label over an alias listed first', () => {
    const models = parseClaudeModels([
      { value: 'small', resolvedModel: 'claude-tiny-1', displayName: 'Small (alias)', supportsEffort: false, supportedEffortLevels: ['low'] },
      { value: 'claude-tiny-1', resolvedModel: 'claude-tiny-1', displayName: 'Tiny 1', supportsFastMode: true },
    ])
    expect(models).toEqual([{ id: 'claude-tiny-1', provider: 'claude', label: 'Tiny 1', efforts: [], current: true }])
  })

  it('leaves efforts to the provider when no entry in the list says whether it takes effort (an older Claude Code)', () => {
    const models = parseClaudeModels([
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
    ])
    expect(models.map((m) => m.efforts)).toEqual([undefined, undefined])
  })

  it('skips entries it cannot read, and reads anything but a list as no models', () => {
    expect(parseClaudeModels([null, 3, { displayName: 'No value' }, { value: 'claude-opus-6' }])).toEqual([
      { id: 'claude-opus-6', provider: 'claude', label: 'claude-opus-6', current: true },
    ])
    expect(parseClaudeModels(undefined)).toEqual([])
    expect(parseClaudeModels({ models: [] })).toEqual([])
  })
})

describe('parseClaudeModels default effort', () => {
  it('gives no model a default effort: Claude Code reports none per model', () => {
    expect(parseClaudeModels(claudeModels()).filter((m) => 'defaultEffort' in m)).toEqual([])
  })
})

describe('parseCodexModels', () => {
  it('reads an entry from an older codex with no tiers, efforts or display name: defaults, never a throw', () => {
    const old = { id: 'gpt-6.9-nova', model: 'gpt-6.9-nova', hidden: false, isDefault: false } as unknown as Model
    const named = { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' } as unknown as Model
    const models = parseCodexModels([old, named])
    expect(byId(models, 'gpt-6.9-nova')).toEqual({ id: 'gpt-6.9-nova', provider: 'codex', label: 'gpt-6.9-nova', current: true })
    expect(byId(models, 'gpt-6.2-sol')).toMatchObject({ label: 'GPT-6.2 Sol' })
    expect(byId(models, 'gpt-6.2-sol')).not.toHaveProperty('efforts')
    expect(byId(models, 'gpt-6.2-sol')).not.toHaveProperty('fast')
  })

  it('marks the newest visible version of each family current; hidden ones never are', () => {
    const models = parseCodexModels(codexModels())
    expect(current(models)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'])
    expect(byId(models, 'codex-auto-review')!.current).toBe(false)
    expect(byId(models, 'gpt-reserve')!.current).toBe(false)
    expect(models).toHaveLength(12)
  })

  it("labels a model as the built-in list does, else its display name with the family set apart", () => {
    const models = parseCodexModels(codexModels())
    expect(byId(models, 'gpt-6.2-sol')!.label).toBe('GPT-6.2 Sol')
    expect(byId(models, 'gpt-6-luna')!.label).toBe('GPT-6 Luna')
    expect(byId(models, 'gpt-5.6-luna')!.label).toBe('GPT-5.6 Luna')
    expect(byId(models, 'gpt-6.1-terra')!.label).toBe('GPT-6.1 Terra')
    // Outside the naming pattern: as the CLI shows it.
    expect(byId(models, 'gpt-reserve')!.label).toBe('GPT-Reserve')
    expect(byId(models, 'codex-auto-review')!.label).toBe('Codex Auto Review')
  })

  it('reads efforts and the priority tier as fast mode', () => {
    const models = parseCodexModels(codexModels())
    expect(byId(models, 'gpt-6.2-sol')).toMatchObject({ fast: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] })
    expect(byId(models, 'gpt-6-luna')!.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    const [slow] = parseCodexModels([{ ...codexModels()[0]!, id: 'gpt-7-sol', serviceTiers: [] }])
    expect(slow).not.toHaveProperty('fast')
  })

  it("reads each model's own default effort, and none where an older codex leaves it out", () => {
    const models = parseCodexModels(codexModels())
    expect(byId(models, 'gpt-6.2-sol')!.defaultEffort).toBe('medium')
    expect(byId(models, 'gpt-6.2-astra')!.defaultEffort).toBe('low')
    expect(byId(models, 'gpt-6.1-terra')!.defaultEffort).toBe('low')
    const [old] = parseCodexModels([{ id: 'gpt-6.9-nova' } as unknown as Model])
    expect(old).not.toHaveProperty('defaultEffort')
  })

  it('reads the legacy additionalSpeedTiers as fast mode when serviceTiers is absent; an empty serviceTiers is still no fast', () => {
    const { serviceTiers: _, ...legacy } = codexModels()[0]!
    const [fast] = parseCodexModels([{ ...legacy, id: 'gpt-7-sol', additionalSpeedTiers: ['fast'] } as unknown as Model])
    expect(fast).toMatchObject({ fast: true })
    const [plain] = parseCodexModels([{ ...legacy, id: 'gpt-7-sol', additionalSpeedTiers: [] } as unknown as Model])
    expect(plain).not.toHaveProperty('fast')
    const [emptied] = parseCodexModels([{ ...codexModels()[0]!, id: 'gpt-7-sol', serviceTiers: [], additionalSpeedTiers: ['fast'] }])
    expect(emptied).not.toHaveProperty('fast')
  })
})

describe('parseAgyModels', () => {
  it('merges the thinking levels into one model, current, with those levels as its efforts', () => {
    expect(parseAgyModels(fixture('agy-models.txt'))).toEqual([
      { id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen', current: true, efforts: ['low', 'medium', 'high', 'xhigh'] },
    ])
  })

  it('includes Max with the other thinking levels for Claude on Antigravity', () => {
    const actual = parseAgyModels([
      'claude-opus-5-5-max\tClaude Opus 5.5 (Max)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    ].join('\n'))
    expect(actual).toEqual([
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'gemini', current: true, efforts: ['low', 'high', 'max'] },
    ])
  })

  it('reads two models and their versions, and a line with no level as a model with no efforts of its own', () => {
    const models = parseAgyModels('gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4.1-neon-high\tGemini 4.1 Neon (High)\ngemini-5-argon\tGemini 5 Argon\n')
    expect(models).toEqual([
      { id: 'gemini-4-neon', provider: 'gemini', label: 'Gemini 4 Neon', current: false, efforts: ['low'] },
      { id: 'gemini-4.1-neon', provider: 'gemini', label: 'Gemini 4.1 Neon', current: true, efforts: ['high'] },
      { id: 'gemini-5-argon', provider: 'gemini', label: 'Gemini 5 Argon', current: true },
    ])
  })

  it('reads output with no model lines (an error message) as no models', () => {
    expect(parseAgyModels('Fetching available models...\nYou are not signed in.\n')).toEqual([])
  })

  it('gives no model a default effort: agy reports none per model', () => {
    expect(parseAgyModels(fixture('agy-models.txt')).filter((m) => 'defaultEffort' in m)).toEqual([])
  })
})
