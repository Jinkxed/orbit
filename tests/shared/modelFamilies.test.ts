import { describe, expect, it } from 'vitest'
import { markCurrent, parseModelId } from '../../src/shared/modelFamilies'
import type { ModelInfo } from '../../src/shared/models'
import type { Provider } from '../../src/shared/types'

const entries = (provider: Provider, ids: string[]): ModelInfo[] => ids.map((id) => ({ id, provider, label: id }))
const currentIds = (models: ModelInfo[]) => models.filter((m) => m.current).map((m) => m.id)

describe('parseModelId', () => {
  it("reads each provider's family and version, dropping a Claude date", () => {
    expect(parseModelId('claude', 'claude-haiku-4-5-20251001')).toEqual({ family: 'haiku', version: [4, 5] })
    expect(parseModelId('claude', 'claude-opus-5')).toEqual({ family: 'opus', version: [5] })
    expect(parseModelId('codex', 'gpt-6.2-sol')).toEqual({ family: 'sol', version: [6, 2] })
    expect(parseModelId('codex', 'gpt-5.6-luna')).toEqual({ family: 'luna', version: [5, 6] })
    expect(parseModelId('gemini', 'gemini-4-hydrogen')).toEqual({ family: 'hydrogen', version: [4] })
  })

  it('gives null for an id outside its provider\'s pattern', () => {
    expect(parseModelId('codex', 'codex-auto-review')).toBeNull()
    expect(parseModelId('codex', 'gpt-reserve')).toBeNull()
    expect(parseModelId('claude', 'gpt-6.2-sol')).toBeNull()
    expect(parseModelId('gemini', 'gemini-hydrogen')).toBeNull()
  })
})

describe('markCurrent', () => {
  it('marks the newest version of each family current, the rest not', () => {
    const marked = markCurrent('codex', entries('codex', ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-luna']))
    expect(currentIds(marked)).toEqual(['gpt-6.2-sol', 'gpt-6-luna'])
    expect(marked.map((m) => m.current)).toEqual([false, true, false, true, false])
  })

  it("picks Claude's current models across families and dated ids", () => {
    const ids = [
      'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8',
      'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
      'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001',
    ]
    expect(currentIds(markCurrent('claude', entries('claude', ids)))).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5'])
  })

  it('never makes current an entry passed in as not current, even the newest of its family; the next newest takes it', () => {
    const models = entries('codex', ['gpt-6.2-sol', 'gpt-6.1-sol'])
    models[0] = { ...models[0]!, current: false }
    const marked = markCurrent('codex', models)
    expect(marked.map((m) => m.current)).toEqual([false, true])
  })

  it('counts an id that does not parse as its own family: current unless passed in as not', () => {
    const models = [...entries('codex', ['codex-auto-review']), { id: 'gpt-reserve', provider: 'codex' as const, label: 'Reserve', current: false }]
    expect(markCurrent('codex', models).map((m) => m.current)).toEqual([true, false])
  })

  it('leaves its input unchanged', () => {
    const models = entries('gemini', ['gemini-4-hydrogen', 'gemini-3-hydrogen'])
    markCurrent('gemini', models)
    expect(models.every((m) => m.current === undefined)).toBe(true)
  })
})
