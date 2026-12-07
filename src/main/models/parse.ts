/**
 * Each CLI's model list read as Orbit's ModelInfo, with `current` set by family (markCurrent). Shapes as probed on
 * 2026-12-07: Claude Code 2.1.319's initialize answer, Codex app-server's model/list, agy 1.5.25's `agy models`.
 */
import { isRecord, isStrings } from '../../shared/guards'
import { markCurrent, parseModelId } from '../../shared/modelFamilies'
import { PROVIDER_EFFORTS, SEED_CATALOG, type ModelInfo } from '../../shared/models'
import type { Model } from '../providers/codex/protocol/v2/Model'
import { THOUGHT_LEVEL_SUFFIX } from '../providers/gemini/transcript'

/**
 * A Claude entry's effort levels. Where the list says per model whether it takes effort (`saysEffort`), a model that
 * does not say true takes none: Claude Code 2.1.319 leaves the key out for Haiku 4.5 rather than saying false. A model
 * that takes effort gets its own list when it gives one. A list that never says (an older Claude Code) leaves every
 * model's efforts to its provider's.
 */
function claudeEfforts(entry: Record<string, unknown>, saysEffort: boolean): Pick<ModelInfo, 'efforts'> {
  if (saysEffort && entry['supportsEffort'] !== true) return { efforts: [] }
  const levels = entry['supportedEffortLevels']
  return isStrings(levels) && levels.length > 0 ? { efforts: levels } : {}
}

/**
 * Claude Code's `models` (its initialize answer): one entry per model an alias or id resolves to, the `default` entry
 * left out (it repeats another). The first entry for a model gives its fields, but a full id's own label beats an
 * alias's. Anything but a list reads as no models.
 */
export function parseClaudeModels(models: unknown): ModelInfo[] {
  if (!Array.isArray(models)) return []
  const saysEffort = models.some((entry) => isRecord(entry) && typeof entry['supportsEffort'] === 'boolean')
  const byId = new Map<string, { model: ModelInfo; alias: boolean }>()
  for (const entry of models) {
    if (!isRecord(entry) || typeof entry['value'] !== 'string' || !entry['value'] || entry['value'] === 'default') continue
    const value = entry['value']
    const resolved = entry['resolvedModel']
    const id = typeof resolved === 'string' && resolved ? resolved : value
    const label = typeof entry['displayName'] === 'string' && entry['displayName'] ? entry['displayName'] : id
    const alias = value !== id
    const known = byId.get(id)
    if (known) {
      if (known.alias && !alias) byId.set(id, { model: { ...known.model, label }, alias: false })
      continue
    }
    byId.set(id, { model: { id, provider: 'claude', label, ...(entry['supportsFastMode'] === true ? { fast: true } : {}), ...claudeEfforts(entry, saysEffort) }, alias })
  }
  return markCurrent('claude', [...byId.values()].map((e) => e.model))
}

/**
 * A Codex model as an older codex may send it: the fields that version did not have yet are missing, not empty.
 */
type CodexEntry = Pick<Model, 'id'> &
  Partial<Pick<Model, 'displayName' | 'hidden' | 'serviceTiers' | 'additionalSpeedTiers' | 'supportedReasoningEfforts' | 'defaultReasoningEffort'>>

/**
 * Whether a Codex model offers fast mode: the `priority` service tier where it lists serviceTiers (an empty list offers
 * none), else the `fast` tier in the additionalSpeedTiers an older codex lists instead.
 */
const codexFast = (m: CodexEntry): boolean =>
  Array.isArray(m.serviceTiers) ? m.serviceTiers.some((t) => t.id === 'priority') : Array.isArray(m.additionalSpeedTiers) && m.additionalSpeedTiers.includes('fast')

/**
 * A Codex model's label: the built-in list's when it has the id, else its display name with the family set apart
 * (`GPT-6-Luna` as `GPT-6 Luna`), else its id. A name outside the naming pattern stays as Codex shows it.
 */
function codexLabel(model: CodexEntry): string {
  const seed = SEED_CATALOG.find((m) => m.id === model.id)
  if (seed) return seed.label
  if (typeof model.displayName !== 'string' || !model.displayName) return model.id
  const family = parseModelId('codex', model.id)?.family
  return family ? model.displayName.replace(new RegExp(`-(${family})$`, 'i'), ' $1') : model.displayName
}

/**
 * Codex's model/list entries: efforts as each lists them (its provider's when it has no such field, as an older codex),
 * its own default effort when it names one, fast mode where it offers it (codexFast), and a hidden model never current. A model listed twice (across pages)
 * is read once.
 */
export function parseCodexModels(data: readonly Model[]): ModelInfo[] {
  const seen = new Set<string>()
  const models = (data as readonly CodexEntry[]).flatMap((m): ModelInfo[] => {
    if (typeof m.id !== 'string' || !m.id || seen.has(m.id)) return []
    seen.add(m.id)
    const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map((e) => e.reasoningEffort) : undefined
    return [
      {
        id: m.id,
        provider: 'codex',
        label: codexLabel(m),
        ...(efforts ? { efforts } : {}),
        ...(typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort ? { defaultEffort: m.defaultReasoningEffort } : {}),
        ...(codexFast(m) ? { fast: true } : {}),
        ...(m.hidden ? { current: false } : {}),
      },
    ]
  })
  return markCurrent('codex', models)
}

/** A label's thinking level in parentheses (` (High)`), which names the level, not the model. */
const LEVEL_LABEL = /\s*\([^()]*\)$/

/**
 * `agy models`: one tab-separated line per model and thinking level (`gemini-4-hydrogen-high\tGemini 4 Hydrogen
 * (High)`). The levels merge into one model whose efforts are the levels listed, lowest first; a model listed with no
 * level takes its provider's. Lines with no tab (`Fetching available models...`, an error) are not models.
 */
export function parseAgyModels(stdout: string): ModelInfo[] {
  const byId = new Map<string, { label: string; levels: Set<string> }>()
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const name = line.slice(0, tab).trim()
    const id = name.replace(THOUGHT_LEVEL_SUFFIX, '')
    if (!id) continue
    const entry = byId.get(id) ?? { label: line.slice(tab + 1).trim().replace(LEVEL_LABEL, '') || id, levels: new Set<string>() }
    if (id !== name) entry.levels.add(name.slice(id.length + 1))
    byId.set(id, entry)
  }
  const models = [...byId].map(([id, { label, levels }]): ModelInfo => {
    const efforts = PROVIDER_EFFORTS.gemini.filter((e) => levels.has(e))
    return { id, provider: 'gemini', label, ...(efforts.length > 0 ? { efforts } : {}) }
  })
  return markCurrent('gemini', models)
}
