import type { AgentPresence, DetectedAgents } from './agents'
import { PROVIDERS } from './types'
import type { AgentChoice, Provider, Run } from './types'

export interface ModelInfo {
  id: string
  provider: Provider
  label: string
  /** Offers fast mode: Claude Code's fastMode setting, or Codex's priority service tier. */
  fast?: true
  /** A Claude model's oldest Claude Code that honors fast mode on it; older ones run it at standard speed. */
  fastSince?: string
}

export const MODEL_CATALOG: ModelInfo[] = [
  { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true },
  { id: 'claude-sonnet-5-5', provider: 'claude', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', provider: 'claude', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', fast: true, fastSince: '2.1.321' },
  { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true },
  { id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', fast: true },
  { id: 'gpt-6.1-terra', provider: 'codex', label: 'GPT-6.1 Terra', fast: true },
  { id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen' },
]

export const findModel = (id: string | undefined): ModelInfo | undefined => MODEL_CATALOG.find((m) => m.id === id)

/** The model's picker label, or its id when it is not in the catalog. */
export const modelLabel = (id: string): string => findModel(id)?.label ?? id

/** The model's label with its speed, as pickers and run headers show it: "Opus 5.5 · Fast". */
export const agentLabel = (model: string, fast: boolean): string => (fast ? `${modelLabel(model)} · Fast` : modelLabel(model))

/** Whether the model offers fast mode; false for a model outside the catalog. */
export const supportsFast = (id: string): boolean => findModel(id)?.fast === true

/**
 * Whether a run's speed can change mid-session: an Orbit run on a model with fast mode. A session another app started
 * keeps the speed that app gave it.
 */
export const speedChangeable = (run: Pick<Run, 'origin' | 'model'>): boolean => run.origin === 'orbit' && supportsFast(run.model)

/**
 * What a Claude run hears, once, when a speed change cannot relaunch its child yet: it applies after the turn and
 * background jobs end. Shared so the fixture says what main says.
 */
export const SPEED_WAITS =
  'Claude Code keeps its current speed until this turn and any background jobs end; the speed you picked applies to the message after that.'

/** Whether dotted version a is at least b ("2.1.321" against "2.1.319"), part by part. */
export function versionAtLeast(a: string, b: string): boolean {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

/**
 * The Claude Code version fast mode on the model needs when the installed one is older. Null when it is offered, and
 * when the installed version is unknown (claudeVersion null): a run that asks then hears from the CLI.
 */
export function fastUnavailable(id: string, claudeVersion: string | null): string | null {
  const model = findModel(id)
  const since = model?.provider === 'claude' ? model.fastSince : undefined
  return since && claudeVersion !== null && !versionAtLeast(claudeVersion, since) ? since : null
}

export const DEFAULT_MODEL: Record<Provider, { model: string; effort?: string }> = {
  claude: { model: 'claude-opus-5-5', effort: 'high' },
  codex: { model: 'gpt-6.2-sol' },
  gemini: { model: 'gemini-4-hydrogen', effort: 'high' },
}

/** The fastest Gemini setup `agy models` lists (2026-12-02), Hydrogen at agy's lowest thought_level: housekeeping's and For You's. */
export const GEMINI_FASTEST: { model: string; effort: string } = { model: 'gemini-4-hydrogen', effort: 'low' }

/** Top of the picker; everything else in the catalog sits under "More". */
export const PICKER_ORDER: string[] = ['claude-opus-5-5', 'gpt-6.2-sol', 'gpt-6.2-astra']

/** Under "More": Fable, Sonnet and Haiku first, then the rest of the catalog in catalog order. */
const MORE_FIRST = ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']
export const PICKER_MORE: string[] = [
  ...MORE_FIRST,
  ...MODEL_CATALOG.map((m) => m.id).filter((id) => !PICKER_ORDER.includes(id) && !MORE_FIRST.includes(id)),
]

/**
 * The agent a second opinion or review defaults to, at its default model and effort, standard speed. Without detection:
 * Codex for a Claude run, Claude otherwise. With it, never a provider found missing: another installed one (Claude then
 * Codex then Gemini), else the source's own provider when installed (a same-provider second opinion), else another
 * whose lookup is unknown, else the source's.
 */
export function defaultCompareChoice(source: Provider, detected?: DetectedAgents | null): AgentChoice {
  const provider = compareProvider(source, detected)
  const d = DEFAULT_MODEL[provider]
  return { provider, model: d.model, effort: d.effort ?? null, fast: false }
}

function compareProvider(source: Provider, detected?: DetectedAgents | null): Provider {
  if (!detected) return source === 'claude' ? 'codex' : 'claude'
  const others = PROVIDERS.filter((p) => p !== source)
  const among = (presence: AgentPresence) => others.find((p) => detected[p] === presence)
  return among('installed') ?? (detected[source] === 'installed' ? source : among('unknown')) ?? source
}
