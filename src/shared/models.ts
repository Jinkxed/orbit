import type { AgentDefault, AgentPresence, DetectedAgents } from './agents'
import { isRecord } from './guards'
import { compareVersions, parseModelId } from './modelFamilies'
import { isOpenRouterModel, OPENROUTER_MODELS, type ModelRoute } from './openrouter'
import { isOrbitDriven } from './outside'
import { CLI_PROVIDERS, type CliProvider, isCliProvider, PROVIDERS } from './types'
import type { AgentChoice, Provider, Run } from './types'

export interface ModelInfo {
  id: string
  provider: Provider
  label: string
  /** Offers fast mode: Claude Code's fastMode setting, or Codex's priority service tier. */
  fast?: true
  /** A Claude model's oldest Claude Code that honors fast mode on it; older ones run it at standard speed. */
  fastSince?: string
  /**
   * Whether it is the newest version of its family its CLI lists (markCurrent), which pickers show unless Chad unchecks
   * it. Absent, as on the built-in list, counts as current.
   */
  current?: boolean
  /** The efforts the model itself takes, lowest first, as its CLI reports them; absent means its provider's. */
  efforts?: readonly string[]
  /** The model's own default effort as its CLI reports it (Codex's defaultReasoningEffort); absent when it reports none. */
  defaultEffort?: string
  /**
   * A model its CLI no longer lists, kept only so stored runs on it still resolve. Pickers, the Settings checklist and
   * For You never offer it; a run already on it still lists it for that run.
   */
  retired?: true
  /**
   * The route the model takes to its host when that is not its provider's own: OpenRouter's router models run as Codex
   * sessions billed to OpenRouter (openrouter.ts). Absent on a provider's own models. A session never switches route.
   */
  route?: ModelRoute
}

/**
 * The models each provider's CLI said the account can use, by provider; a provider not read yet is absent. Only the
 * agent CLIs are read: the dot keeps its one built-in entry.
 */
export type DiscoveredModels = Partial<Record<CliProvider, ModelInfo[]>>

/**
 * The efforts each provider's CLI takes, lowest first, as they listed them on 2026-12-03: `claude --help` (--effort),
 * Codex's model/list (supportedReasoningEfforts, the same on every model in the catalog), agy's thought_level options.
 * The dot takes none: ChatGPT runs it as it chooses.
 */
export const PROVIDER_EFFORTS: Record<Provider, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  gemini: ['low', 'medium', 'high', 'xhigh'],
  copilot: [],
  dot: [],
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

/** The dot's one model id: a dot run has no model to choose. */
export const DOT_MODEL = 'dot'

/**
 * The built-in list: what the catalog holds before any CLI was asked, and the ids that always resolve, so a run on one
 * never goes unknown whatever discovery lists later. The dot's entry is only ever this one: no CLI lists it.
 */
export const SEED_CATALOG: ModelInfo[] = [
  { id: 'claude-opus-5-5', provider: 'claude', label: 'Opus 5.5', fast: true },
  { id: 'claude-sonnet-5-5', provider: 'claude', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', provider: 'claude', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', provider: 'claude', label: 'Fable 5.2', fast: true, fastSince: '2.1.321' },
  { id: 'gpt-6.2-sol', provider: 'codex', label: 'GPT-6.2 Sol', fast: true },
  { id: 'gpt-6.2-astra', provider: 'codex', label: 'GPT-6.2 Astra', fast: true },
  { id: 'gpt-6.1-terra', provider: 'codex', label: 'GPT-6.1 Terra', fast: true },
  // OpenRouter's router models, run on Codex: no CLI lists them, so discovery never replaces or retires them.
  ...OPENROUTER_MODELS,
  { id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen' },
  { id: 'copilot-default', provider: 'copilot', label: 'Copilot default' },
  // The ChatGPT dot's one conversation. Never among pickerRows: the picker shows it from the dot's status.
  { id: DOT_MODEL, provider: 'dot', label: 'dot' },
]

/** Antigravity offers Anthropic's own model IDs, which can also be listed by Claude Code. */
const isGeminiClaude = (id: string, provider: Provider) => provider === 'gemini' && id.startsWith('claude-')

/** Older Orbit versions could store a Max thinking level as a separate Antigravity model. */
export const geminiModelId = (id: string): string => (id.startsWith('claude-') ? id.replace(/-max$/, '') : id)

/** Older Antigravity sessions encoded Max in the model ID, overriding any saved effort. */
export const geminiEffort = <T extends string | null | undefined>(model: string, effort: T): T | 'max' =>
  geminiModelId(model) === model ? effort : 'max'

/** A picker and preference key. Keep existing keys except for the Antigravity route to a Claude model. */
export const modelKey = (id: string, provider: Provider): string => (isGeminiClaude(id, provider) ? `gemini:${geminiModelId(id)}` : id)

const SEED_BY_ID = new Map(SEED_CATALOG.map((m) => [m.id, m]))

/** The live catalog and what is read from it often, built once each time it changes (setDiscovered). */
interface Built {
  all: ModelInfo[]
  byId: Map<string, ModelInfo>
  /** Each provider's own models in providerCatalog order: routed ones (ModelInfo.route) are in routeCatalog instead. */
  byProvider: Record<Provider, ModelInfo[]>
  /** The routed models (OpenRouter's), by route, in seed order. */
  byRoute: Record<ModelRoute, ModelInfo[]>
  /** Each model's family (parseModelId), or its id when it does not parse. */
  family: Map<string, string>
}

/**
 * Indexes the catalog by id, and sorts each provider's models: current ones first, then by family (in the order its CLI
 * first lists each), newest version first.
 */
function build(all: ModelInfo[]): Built {
  const familyOf = new Map<string, string>()
  const byProvider = Object.fromEntries(
    PROVIDERS.map((provider) => {
      const ranked = all
        .filter((m) => m.provider === provider && !m.route)
        .map((model) => {
          const parsed = parseModelId(provider, model.id)
          const family = parsed?.family ?? model.id
          familyOf.set(modelKey(model.id, provider), family)
          return { model, family, version: parsed?.version ?? [] }
        })
      const families = [...new Set(ranked.map((r) => r.family))]
      ranked.sort(
        (a, b) =>
          Number(a.model.current === false) - Number(b.model.current === false) ||
          families.indexOf(a.family) - families.indexOf(b.family) ||
          compareVersions(b.version, a.version),
      )
      return [provider, ranked.map((r) => r.model)]
    }),
  ) as Record<Provider, ModelInfo[]>
  return { all, byId: new Map(all.map((m) => [modelKey(m.id, m.provider), m])), byProvider, byRoute: { openrouter: all.filter((m) => m.route === 'openrouter') }, family: familyOf }
}

/** Fold old Antigravity caches that listed Max as an additional model into the base model, before the next CLI read. */
function geminiCatalog(models: ModelInfo[]): ModelInfo[] {
  const byId = new Map(models.map((model) => [model.id, model]))
  for (const model of models) {
    const id = geminiModelId(model.id)
    if (id === model.id) continue
    byId.delete(model.id)
    const base = byId.get(id)
    if (model.retired && base) continue
    const current = base && !base.retired ? base : { ...model, id, efforts: [] }
    byId.set(id, { ...current, efforts: [...new Set([...(current.efforts ?? PROVIDER_EFFORTS.gemini), 'max'])] })
  }
  return [...byId.values()]
}

/** The live catalog: the seed merged with the last discovered models (setDiscovered). */
let live: Built = build(SEED_CATALOG)

/**
 * Replaces the discovered models the catalog is built from. For each provider discovered, its entries replace the seed
 * entries with the same id (keeping the seed's fastSince, which no CLI reports), and seed ids it left out stay retired:
 * they still resolve, for runs stored on them, but nothing offers them, as for any model the account's CLI does not
 * list. A provider not discovered keeps its seed as is.
 */
export function setDiscovered(models: DiscoveredModels): void {
  live = build(
    PROVIDERS.flatMap((provider) => {
      const seed = SEED_CATALOG.filter((m) => m.provider === provider)
      const found = isCliProvider(provider) ? models[provider] : undefined
      if (!found) return seed
      // A routed model (OpenRouter's) is Orbit's own entry, never in its CLI's list: it stays as seeded.
      const ids = new Set(found.map((m) => m.id))
      return [
        ...seed.filter((m) => m.route && !ids.has(m.id)),
        // A seed model whose fast mode needs a newer Claude Code keeps that version, and fast mode only as its CLI
        // reports it: a CLI below the version lists it without, and fastUnavailable then says which version it needs.
        ...(provider === 'gemini' ? geminiCatalog(found) : found).map((m) => {
          const since = provider === 'claude' ? SEED_BY_ID.get(m.id)?.fastSince : undefined
          return since ? { ...m, fastSince: since } : m
        }),
        ...seed.filter((m) => !m.route && !ids.has(m.id)).map((m): ModelInfo => ({ ...m, current: false, retired: true })),
      ]
    }),
  )
}

/** Every model Orbit knows: the seed merged with the discovered ones, by provider. */
export const catalog = (): ModelInfo[] => live.all

/**
 * The provider's models in the order Settings and pickers list them: current ones first, then by family (in the order
 * its CLI first lists each), newest version first. The array is the catalog's own: callers must not change it.
 */
export const providerCatalog = (provider: Provider): readonly ModelInfo[] => live.byProvider[provider]

/**
 * The models on a route (OpenRouter's), in the order its band and pickers list them. Kept out of their provider's
 * catalog: a provider's default, checklist, housekeeping and Tasks choices are its own models only. The array is the
 * catalog's own: callers must not change it.
 */
export const routeCatalog = (route: ModelRoute): readonly ModelInfo[] => live.byRoute[route]

/**
 * The route a model takes (ModelInfo.route), or, for an id outside the catalog (a usage record's), OpenRouter's when
 * the id is one of its own (isOpenRouterModel); undefined on a provider's own route.
 */
export const modelRoute = (id: string | null | undefined, provider?: Provider): ModelRoute | undefined => {
  if (typeof id !== 'string') return undefined
  const model = findModel(id, provider)
  return model ? model.route : isOpenRouterModel(id) ? 'openrouter' : undefined
}

/** The setting holding Chad's model checklist: model id to shown or not, only where he changed it from the default. */
export const MODELS_SHOWN_KEY = 'models.shown'

/** The stored checklist overrides; anything that is not a JSON object of booleans (bad JSON, other values) is dropped. */
export function parseShown(raw: string | null): Record<string, boolean> {
  let value: unknown
  try {
    value = raw === null ? null : JSON.parse(raw)
  } catch {
    return {}
  }
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
}

/** The same Claude model from the other CLI, if both offer it. */
export function otherModelRoute(model: ModelInfo): ModelInfo | undefined {
  if (model.provider !== 'claude' && !isGeminiClaude(model.id, model.provider)) return undefined
  const other = findModel(model.id, model.provider === 'claude' ? 'gemini' : 'claude')
  return other?.retired ? undefined : other
}

/**
 * Picker defaults for Claude models offered through Antigravity. Explicit choices always win.
 */
export function effectiveModelVisibility(overrides: Record<string, boolean>, claudeUnavailable: boolean, geminiUnavailable: boolean, geminiDefault?: string) {
  if (geminiUnavailable || (!claudeUnavailable && !geminiDefault)) return overrides
  const savedGeminiModel = findModel(geminiDefault, 'gemini')
  const defaults = providerCatalog('gemini').flatMap((model): [string, true][] => {
    const key = modelKey(model.id, 'gemini')
    if (key === model.id || model.retired || overrides[key] !== undefined || overrides[model.id] === false) return []
    // An old saved Gemini default names its route via agent.preferred. With no usable Claude CLI, offer current cloud models.
    return model === savedGeminiModel || (claudeUnavailable && model.current !== false) ? [[key, true]] : []
  })
  return defaults.length ? { ...overrides, ...Object.fromEntries(defaults) } : overrides
}

/** Whether the model shows in pickers. Claude Code is the default when both CLIs offer the same model. */
export function modelShown(model: ModelInfo, shown: Record<string, boolean>): boolean {
  if (model.retired) return false
  const other = otherModelRoute(model)
  if (model.provider === 'claude') {
    const cloudKey = modelKey(model.id, 'gemini')
    if (cloudKey !== model.id && shown[cloudKey] === true) return !other && model.current !== false
  }
  const override = shown[modelKey(model.id, model.provider)]
  if (typeof override === 'boolean') return override
  if (isGeminiClaude(model.id, model.provider)) {
    const legacyMax = shown[`${model.id}-max`] === true
    if (other) return shown[model.id] === false && legacyMax
    if (legacyMax) return true
    // An unqualified override was for the only route before the cloud model was discovered.
    const legacy = shown[model.id]
    if (typeof legacy === 'boolean') return legacy
  }
  return model.current !== false
}

/** A pick changes both routes atomically when the same model is offered through both CLIs. */
export function withModelShown(shown: Record<string, boolean>, id: string, on: boolean): Record<string, boolean> {
  const next = { ...shown, [id]: on }
  const model = findModel(id)
  if (!model) return next
  const cloudClaude = isGeminiClaude(model.id, model.provider)
  const cloudKey = modelKey(model.id, 'gemini')
  const hasCloudChoice = model.provider === 'claude' && cloudKey !== id && (findModel(model.id, 'gemini') || typeof shown[cloudKey] === 'boolean')
  // Remember the other route even when discovery is temporarily missing it.
  if (on && cloudClaude) next[model.id] = false
  if (on && hasCloudChoice) next[cloudKey] = false
  if (!cloudClaude && !hasCloudChoice && (model.current !== false) === on) delete next[id]
  return next
}

/** The provider's models pickers list, and its own current choice when it is a running session. */
export function listedModels(provider: Provider, shown: Record<string, boolean>, keep?: string): ModelInfo[] {
  return listedIn(providerCatalog(provider), shown, findModel(keep, provider))
}

/** The models of `models` pickers list: those Chad's checklist shows, and `kept` (a running session's own) whether or not. */
const listedIn = (models: readonly ModelInfo[], shown: Record<string, boolean>, kept: ModelInfo | undefined): ModelInfo[] =>
  models.filter((m) => m === kept || modelShown(m, shown))

/** Unqualified IDs keep their native Claude meaning. Use the provider for a known run or a wire ID. */
export function findModel(id: string | undefined, provider?: Provider): ModelInfo | undefined {
  if (typeof id !== 'string') return undefined
  if (provider === undefined) return live.byId.get(id) ?? live.byId.get(modelKey(id, 'gemini'))
  const model = live.byId.get(modelKey(id, provider))
  return model?.provider === provider ? model : undefined
}

/** The model's picker label, or its id when it is not in the catalog. */
export const modelLabel = (id: string, provider?: Provider): string => findModel(id, provider)?.label ?? id

/**
 * The model's label with its effort and speed, as pickers and run headers show them: "Opus 5.5 · High · Fast". A null
 * effort (the model's own default, or a session another app started) is left out.
 */
export const agentLabel = (model: string, fast: boolean, effort: string | null = null, provider?: Provider): string =>
  [modelLabel(model, provider), effort && effortLabel(effort), fast && 'Fast'].filter(Boolean).join(' · ')

/**
 * The efforts the model takes, lowest first: its own as its CLI reported them, else its provider's; none for a model
 * outside the catalog.
 */
export const effortsFor = (id: string, provider?: Provider): readonly string[] => {
  const model = findModel(id, provider)
  return model ? (model.efforts ?? PROVIDER_EFFORTS[model.provider]) : []
}

/**
 * The effort a new run on the model starts at: its provider's (DEFAULT_MODEL) when the model takes it, else the model's
 * own as its CLI reports it (ModelInfo.defaultEffort), else one it takes (medium when it does, else its lowest), so Orbit
 * names one for every model that takes an effort (Codex's config.toml model_reasoning_effort never decides a new
 * session's). Null on a model that takes none, and outside the catalog.
 */
export function defaultEffort(id: string, provider?: Provider): string | null {
  const model = findModel(id, provider)
  const efforts = effortsFor(id, provider)
  const named = [model && DEFAULT_MODEL[model.provider].effort, model?.defaultEffort, 'medium'].find((e) => e !== undefined && efforts.includes(e))
  return named ?? efforts[0] ?? null
}

/**
 * Whether a run on the model may name the effort. Null (the CLI's own default) always; on a catalog model, only one it
 * takes (effortsFor), so none at all on a model that takes no effort. A model outside the catalog (a run on one since
 * dropped from it, adopted or reviewed again) keeps the effort it was stored with: Orbit has no list to check it against.
 */
export const effortAllowed = (model: string, effort: string | null | undefined, provider?: Provider): boolean =>
  effort == null || findModel(model, provider) === undefined || effortsFor(model, provider).includes(effort)

/**
 * The effort a run moved onto the model takes in place of one the model does not: the model's own default as its CLI
 * reports it (ModelInfo.defaultEffort) when the model takes it, else the one a new run starts at (defaultEffort). None
 * only on a model that takes no effort. Named outright, so the run stores and shows the level it runs at, and the CLI is
 * never left on a level the model refuses.
 */
export function replacementEffort(id: string, provider?: Provider): string | null {
  const own = findModel(id, provider)?.defaultEffort
  return own !== undefined && effortsFor(id, provider).includes(own) ? own : defaultEffort(id, provider)
}

/** The effort a run on the model names: `effort` when the model takes it (effortAllowed), else replacementEffort. */
export const allowedEffort = (model: string, effort: string | null, provider?: Provider): string | null =>
  effortAllowed(model, effort, provider) ? effort : replacementEffort(model, provider)

/**
 * Refuses an effort the model does not take (effortAllowed): it would reach the CLI as a value it refuses, or show an
 * effort it never ran.
 */
export function assertEffort(model: string, effort: string | null | undefined, provider?: Provider): void {
  if (!effortAllowed(model, effort, provider)) throw new Error(`Unknown effort ${effort} for ${model}`)
}

type RunSettingsModel = Pick<Run, 'origin' | 'model'> & Partial<Pick<Run, 'provider' | 'outside'>>

/** Whether Orbit controls a run's settings mid-session: a run Orbit drives on an agent CLI's catalog model. */
export const controllable = (run: RunSettingsModel): boolean =>
  isOrbitDriven(run) && isCliProvider(findModel(run.model, run.provider)?.provider)

/** Whether a run's effort can change mid-session: a controllable run on a model that takes efforts. */
export const effortChangeable = (run: RunSettingsModel): boolean => controllable(run) && effortsFor(run.model, run.provider).length > 0

/**
 * The models a run may switch to mid-session (setModel): every catalog model of its own provider, in picker order
 * (top, then More), whether Chad's checklist shows it or not; what a picker offers of them is listedModels' call.
 * Only runs Orbit controls (controllable) can switch. A session stays with its CLI and on its model's route
 * (ModelInfo.route).
 */
export function switchableModels(run: Pick<Run, 'origin' | 'model' | 'outside'> & Partial<Pick<Run, 'provider'>>): string[] {
  const model = findModel(run.model, run.provider)
  const provider = model?.provider
  if (!controllable(run) || provider === undefined) return []
  // Codex cannot move a thread to another model provider, so a run stays on its model's route (OpenRouter's, or none).
  if (model?.route) return routeCatalog(model.route).filter((m) => !m.retired || m === model).map((m) => m.id)
  const { top, more } = inPickerOrder((p) => (p === provider ? providerCatalog(p).filter((m) => !m.retired || m === model) : []))
  // Copilot default delegates the choice at creation. It is not a native model to switch back to.
  return [...top, ...more].filter(m => provider !== 'copilot' || m.id !== 'copilot-default' || m.id === run.model).map(m => m.id)
}

/** Settings for an existing session retain its current model, including a hidden or legacy choice. */
export function listedRunModels(run: Pick<Run, 'model' | 'origin' | 'provider' | 'outside'>, shown: Record<string, boolean>): ModelInfo[] {
  const current = findModel(run.model, run.provider)
  const models = switchableModels(run).flatMap(id => findModel(id, run.provider) ?? [])
  return listedIn(models, shown, current)
}

/**
 * Picking a model picks its provider and that model's default effort (defaultEffort). The effort of the choice it was
 * picked from (`from`) carries over, to another provider's model too (Opus at High to a Codex model stays at High),
 * when the model takes it; one it does not take becomes the model's own default (replacementEffort), named. Fast mode
 * carries over to a model that offers it and drops on one that does not. A run switching model mid-session (setModel)
 * moves to the same.
 */
export function choiceForModel(modelId: string, fast = false, from?: Pick<AgentChoice, 'effort'>, provider?: Provider): AgentChoice {
  const model = findModel(modelId, provider)
  if (!model) throw new Error(`Unknown model ${modelId}`)
  const carrying = from?.effort ?? null
  const effort = carrying === null
    ? defaultEffort(model.id, model.provider)
    : allowedEffort(model.id, carrying, model.provider)
  return { provider: model.provider, model: model.id, effort, fast: fast && model.fast === true }
}

/** Resolve a model offered through two CLIs the same way on Home and the phone. */
export function visibleChoice(choice: AgentChoice, shown: Record<string, boolean>, available: (provider: Provider) => boolean): AgentChoice {
  const model = findModel(choice.model, choice.provider)
  const other = model && otherModelRoute(model)
  return model && other && !modelShown(model, shown) && modelShown(other, shown) && available(other.provider)
    ? choiceForModel(other.id, choice.fast, choice, other.provider)
    : choice
}

/**
 * A stored model (its key, as settings keep it) and effort as a choice to start on; undefined when Orbit no longer lists
 * the model or has retired it, so a stored choice never starts, or shows as picked, on a model that cannot start.
 */
export function storedChoice(model: string, effort: string | null): AgentChoice | undefined {
  const found = findModel(model)
  return found && !found.retired ? choiceForModel(found.id, false, { effort }, found.provider) : undefined
}

/** Whether the model offers fast mode; false for a model outside the catalog. */
export const supportsFast = (id: string, provider?: Provider): boolean => findModel(id, provider)?.fast === true

/**
 * Whether a run's speed can change mid-session, to `to` when given: a controllable run on a model with fast mode. A
 * fast run can always turn it off (`to` false), even on a model the catalog no longer lists with fast mode.
 */
export const speedChangeable = (run: RunSettingsModel & { fast?: boolean }, to?: boolean): boolean =>
  controllable(run) && (supportsFast(run.model, run.provider) || (to === false && run.fast === true))

/**
 * What a Claude run hears, once, when a model, speed or effort change cannot relaunch its child yet: it applies after the turn
 * and background jobs end. Shared so the fixture says what main says.
 */
export const SPEED_WAITS =
  'Claude Code keeps its current model, speed and effort until this turn and any background jobs end; what you picked applies to the message after that.'

/** Dotted versions in order, part by part ("2.1.321" after "2.1.319"): below 0 when a is older, 0 when equal, above 0 when newer. */
export const versionOrder = (a: string, b: string): number => compareVersions(a.split('.').map(Number), b.split('.').map(Number))

/** Whether dotted version a is at least b ("2.1.321" against "2.1.319"), part by part. */
export const versionAtLeast = (a: string, b: string): boolean => versionOrder(a, b) >= 0

/**
 * The Claude Code version fast mode on the model needs when the installed one is older, whether or not that older CLI
 * lists fast mode on it. Null at or past that version (fast mode is then what the CLI reports: supportsFast), for a
 * model with no such version, and when the installed version is unknown (claudeVersion null): a run that asks then
 * hears from the CLI.
 */
export function fastUnavailable(id: string, claudeVersion: string | null, provider?: Provider): string | null {
  const model = findModel(id, provider)
  const since = model?.provider === 'claude' ? model.fastSince : undefined
  return since && claudeVersion !== null && !versionAtLeast(claudeVersion, since) ? since : null
}

export const DEFAULT_MODEL: Record<Provider, { model: string; effort?: string }> = {
  claude: { model: 'claude-opus-5-5', effort: 'high' },
  codex: { model: 'gpt-6.2-sol', effort: 'high' },
  gemini: { model: 'gemini-4-hydrogen', effort: 'high' },
  copilot: { model: 'copilot-default' },
  dot: { model: DOT_MODEL },
}

/**
 * The model new work on the provider starts on: its DEFAULT_MODEL, unless that is retired (its CLI no longer lists it),
 * then the provider's first current model in providerCatalog order, else DEFAULT_MODEL's all the same.
 */
export function availableDefault(provider: Provider): string {
  const { model } = DEFAULT_MODEL[provider]
  if (!findModel(model, provider)?.retired) return model
  return providerCatalog(provider).find((m) => m.current !== false && !m.retired)?.id ?? model
}

/**
 * What new work on the provider starts on: the default saved in Settings (`saved`) while its model is the provider's and
 * listed, at its effort and speed, else the provider's available default (availableDefault) at its default effort; Fast
 * when `fast` too.
 */
export function startingChoice(provider: Provider, saved: AgentDefault | null = null, fast = false): AgentChoice {
  const model = saved && findModel(saved.model, provider)
  if (!model || model.retired) return choiceForModel(availableDefault(provider), fast, undefined, provider)
  const effort = provider === 'gemini' ? geminiEffort(saved.model, saved.effort) : saved.effort
  return choiceForModel(model.id, fast || saved.fast, { effort }, provider)
}

/** The fastest Gemini setup `agy models` lists (2026-12-02), Hydrogen at agy's lowest thought_level: housekeeping's and Tasks'. */
export const GEMINI_FASTEST: { model: string; effort: string } = { model: 'gemini-4-hydrogen', effort: 'low' }

/** The families whose current model tops the picker, in order; a new version takes its family's place. */
const TOP_FAMILIES: readonly (readonly [CliProvider, string])[] = [
  ['claude', 'opus'],
  ['codex', 'sol'],
  ['codex', 'astra'],
]

/**
 * What naming a provider alone ("codex", "claude") means: its newest current model of the families that top the picker
 * (TOP_FAMILIES), the earlier family on a tie, or for a provider with none there (Gemini), its newest current model.
 */
export function newestTopModel(provider: CliProvider): ModelInfo | undefined {
  const listed = providerCatalog(provider).filter((m) => !m.retired && m.current !== false)
  const { top } = inPickerOrder((p) => (p === provider ? listed : []))
  const ranked = (top.length ? top : listed).flatMap((model) => {
    const parsed = parseModelId(provider, model.id)
    return parsed ? [{ model, version: parsed.version }] : []
  })
  // A stable sort keeps the earlier family first on a tie.
  return ranked.sort((a, b) => compareVersions(b.version, a.version))[0]?.model ?? findModel(availableDefault(provider), provider)
}

/** Claude's families listed first under More, in this order, ahead of its others. */
const MORE_FIRST = ['fable', 'sonnet', 'haiku']

/**
 * The models `models` gives each provider, in picker order: on top the current Opus, Sol and Astra, and under More every
 * other, by provider then in providerCatalog order (Claude's current Fable, Sonnet and Haiku first).
 */
function inPickerOrder(models: (provider: CliProvider) => readonly ModelInfo[]): { top: ModelInfo[]; more: ModelInfo[] } {
  const listed = new Map(CLI_PROVIDERS.map((provider) => [provider, models(provider)]))
  const top = TOP_FAMILIES.flatMap(([provider, family]) => {
    const model = listed.get(provider)?.find((m) => m.current !== false && live.family.get(modelKey(m.id, m.provider)) === family)
    return model ? [model] : []
  })
  const rank = (m: ModelInfo) => {
    const i = m.provider === 'claude' ? MORE_FIRST.indexOf(live.family.get(modelKey(m.id, m.provider)) ?? '') : -1
    return i < 0 ? MORE_FIRST.length : i
  }
  const more = [...listed.values()].flatMap((models) =>
    models.filter((m) => !top.includes(m)).sort((a, b) => Number(a.current === false) - Number(b.current === false) || rank(a) - rank(b)),
  )
  return { top, more }
}

/**
 * The picker's rows. The selected route (already fitted to the available providers) takes precedence over a second
 * route to that model, so a hidden or missing provider cannot make the current row vanish.
 */
export function pickerRows(shown: Record<string, boolean>, keep?: string): { top: string[]; more: string[]; openrouter: string[] } {
  const kept = findModel(keep)
  const other = kept && otherModelRoute(kept)
  const { top, more } = inPickerOrder((provider) =>
    providerCatalog(provider).filter((m) => m === kept || (m !== other && modelShown(m, shown))),
  )
  const key = (m: ModelInfo) => modelKey(m.id, m.provider)
  // OpenRouter's rows, for the picker to list under More when OpenRouter is offered (openRouterOffered).
  const openrouter = listedIn(routeCatalog('openrouter'), shown, kept)
  return { top: top.map(key), more: more.map(key), openrouter: openrouter.map(key) }
}
