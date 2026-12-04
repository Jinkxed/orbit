import type { AgentPresence, DetectedAgents } from './agents'
import { isObserved } from './outside'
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

/**
 * The efforts each provider's CLI takes, lowest first, as they listed them on 2026-12-03: `claude --help` (--effort),
 * Codex's model/list (supportedReasoningEfforts, the same on every model in the catalog), agy's thought_level options.
 */
export const PROVIDER_EFFORTS: Record<Provider, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  gemini: ['low', 'medium', 'high', 'xhigh'],
}

const EFFORT_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

/** An effort's name in pickers and run headers ("Extra high"); one Orbit does not know shows as is. */
export const effortLabel = (effort: string): string => EFFORT_LABEL[effort] ?? effort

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

/**
 * The model's label with its effort and speed, as pickers and run headers show them: "Opus 5.5 · High · Fast". A null
 * effort (the model's own default, or a session another app started) is left out.
 */
export const agentLabel = (model: string, fast: boolean, effort: string | null = null): string =>
  [modelLabel(model), effort && effortLabel(effort), fast && 'Fast'].filter(Boolean).join(' · ')

/** The efforts the model takes, lowest first; none for a model outside the catalog. */
export const effortsFor = (id: string): readonly string[] => {
  const model = findModel(id)
  return model ? PROVIDER_EFFORTS[model.provider] : []
}

/**
 * The effort a new run on the model starts at: its provider's (DEFAULT_MODEL). Null for Codex, which then runs at its own
 * default (config.toml's model_reasoning_effort, else the model's), and outside the catalog.
 */
export function defaultEffort(id: string): string | null {
  const model = findModel(id)
  return model ? (DEFAULT_MODEL[model.provider].effort ?? null) : null
}

/**
 * A catalog model's effort is null (the CLI's own default) or one the model takes (effortsFor): anything else would
 * reach the CLI as a value it refuses, or show an effort it never ran. A model outside the catalog (a run on one since
 * dropped from it, adopted or reviewed again) keeps the effort it was stored with: Orbit has no list to check it against.
 */
export function assertEffort(model: string, effort: string | null | undefined): void {
  const levels = effortsFor(model)
  if (effort != null && levels.length > 0 && !levels.includes(effort)) throw new Error(`Unknown effort ${effort} for ${model}`)
}

/** Whether a run's effort can change mid-session: an Orbit run on a catalog model (as speedChangeable). */
export const effortChangeable = (run: Pick<Run, 'origin' | 'model'>): boolean => run.origin === 'orbit' && effortsFor(run.model).length > 0

/**
 * The models a run can switch to mid-session (setModel): its own provider's, in picker order (PICKER_ORDER, then
 * PICKER_MORE), its own among them. None where its effort cannot change either (effortChangeable: an outside session's
 * run, or a model outside the catalog), nor while another app drives its session (isObserved: taking it back reads the
 * model from that app's record). Another provider's model is never offered: a session stays with its CLI.
 */
export function switchableModels(run: Pick<Run, 'origin' | 'model' | 'outside'>): string[] {
  const provider = findModel(run.model)?.provider
  return effortChangeable(run) && !isObserved(run) ? [...PICKER_ORDER, ...PICKER_MORE].filter((id) => findModel(id)?.provider === provider) : []
}

/**
 * Picking a model picks its provider and that model's default effort (defaultEffort). The effort of the choice it was
 * picked from (`from`) carries over within the same provider when the model takes it. Fast mode carries over to a model
 * that offers it and drops on one that does not. A run switching model mid-session (setModel) moves to the same.
 */
export function choiceForModel(modelId: string, fast = false, from?: Pick<AgentChoice, 'provider' | 'effort'>): AgentChoice {
  const model = findModel(modelId)
  if (!model) throw new Error(`Unknown model ${modelId}`)
  const carried = from?.provider === model.provider && from.effort !== null && effortsFor(model.id).includes(from.effort)
  return { provider: model.provider, model: model.id, effort: carried ? from.effort : defaultEffort(model.id), fast: fast && supportsFast(model.id) }
}

/** Whether the model offers fast mode; false for a model outside the catalog. */
export const supportsFast = (id: string): boolean => findModel(id)?.fast === true

/**
 * Whether a run's speed can change mid-session: an Orbit run on a model with fast mode. A session another app started
 * keeps the speed that app gave it.
 */
export const speedChangeable = (run: Pick<Run, 'origin' | 'model'>): boolean => run.origin === 'orbit' && supportsFast(run.model)

/**
 * What a Claude run hears, once, when a model, speed or effort change cannot relaunch its child yet: it applies after the turn
 * and background jobs end. Shared so the fixture says what main says.
 */
export const SPEED_WAITS =
  'Claude Code keeps its current model, speed and effort until this turn and any background jobs end; what you picked applies to the message after that.'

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

/** The fastest Gemini setup `agy models` lists (2026-12-02), Hydrogen at agy's lowest thought_level: housekeeping's and Tasks'. */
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
  const { model } = DEFAULT_MODEL[provider]
  return { provider, model, effort: defaultEffort(model), fast: false }
}

function compareProvider(source: Provider, detected?: DetectedAgents | null): Provider {
  if (!detected) return source === 'claude' ? 'codex' : 'claude'
  const others = PROVIDERS.filter((p) => p !== source)
  const among = (presence: AgentPresence) => others.find((p) => detected[p] === presence)
  return among('installed') ?? (detected[source] === 'installed' ? source : among('unknown')) ?? source
}
