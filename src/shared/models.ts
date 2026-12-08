import type { AgentPresence, DetectedAgents } from './agents'
import { isRecord } from './guards'
import { compareVersions, parseModelId } from './modelFamilies'
import { isObserved } from './outside'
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
  { id: 'gemini-4-hydrogen', provider: 'gemini', label: 'Gemini 4 Hydrogen' },
  // The ChatGPT dot's one conversation. Never among pickerRows: the picker shows it from the dot's status.
  { id: DOT_MODEL, provider: 'dot', label: 'dot' },
]

const SEED_BY_ID = new Map(SEED_CATALOG.map((m) => [m.id, m]))

/** The live catalog and what is read from it often, built once each time it changes (setDiscovered). */
interface Built {
  all: ModelInfo[]
  byId: Map<string, ModelInfo>
  /** Each provider's models in providerCatalog order. */
  byProvider: Record<Provider, ModelInfo[]>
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
        .filter((m) => m.provider === provider)
        .map((model) => {
          const parsed = parseModelId(provider, model.id)
          const family = parsed?.family ?? model.id
          familyOf.set(model.id, family)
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
  return { all, byId: new Map(all.map((m) => [m.id, m])), byProvider, family: familyOf }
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
      const ids = new Set(found.map((m) => m.id))
      return [
        // A seed model whose fast mode needs a newer Claude Code keeps that version, and fast mode only as its CLI
        // reports it: a CLI below the version lists it without, and fastUnavailable then says which version it needs.
        ...found.map((m) => {
          const since = SEED_BY_ID.get(m.id)?.fastSince
          return since ? { ...m, fastSince: since } : m
        }),
        ...seed.filter((m) => !ids.has(m.id)).map((m): ModelInfo => ({ ...m, current: false, retired: true })),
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

/**
 * Whether the model shows in pickers: as Chad checked it in Settings, else when it is current. A retired model never
 * does, whatever the checklist says.
 */
export function modelShown(model: ModelInfo, shown: Record<string, boolean>): boolean {
  if (model.retired) return false
  const override = shown[model.id]
  return typeof override === 'boolean' ? override : model.current !== false
}

/**
 * The provider's models pickers list: those Chad's checklist shows (modelShown, never a retired one), in providerCatalog
 * order, and `keep` (the model already chosen, such as a run's own) whether shown or retired or not.
 */
export const listedModels = (provider: Provider, shown: Record<string, boolean>, keep?: string): ModelInfo[] =>
  providerCatalog(provider).filter((m) => m.id === keep || modelShown(m, shown))

export const findModel = (id: string | undefined): ModelInfo | undefined => (id === undefined ? undefined : live.byId.get(id))

/** The model's picker label, or its id when it is not in the catalog. */
export const modelLabel = (id: string): string => findModel(id)?.label ?? id

/**
 * The model's label with its effort and speed, as pickers and run headers show them: "Opus 5.5 · High · Fast". A null
 * effort (the model's own default, or a session another app started) is left out.
 */
export const agentLabel = (model: string, fast: boolean, effort: string | null = null): string =>
  [modelLabel(model), effort && effortLabel(effort), fast && 'Fast'].filter(Boolean).join(' · ')

/**
 * The efforts the model takes, lowest first: its own as its CLI reported them, else its provider's; none for a model
 * outside the catalog.
 */
export const effortsFor = (id: string): readonly string[] => {
  const model = findModel(id)
  return model ? (model.efforts ?? PROVIDER_EFFORTS[model.provider]) : []
}

/**
 * The effort a new run on the model starts at: its provider's (DEFAULT_MODEL), when the model takes it. Null for Codex,
 * which then runs at its own default (config.toml's model_reasoning_effort, else the model's), for a model whose own
 * levels lack its provider's default, and outside the catalog.
 */
export function defaultEffort(id: string): string | null {
  const model = findModel(id)
  const effort = model && DEFAULT_MODEL[model.provider].effort
  return effort && effortsFor(id).includes(effort) ? effort : null
}

/**
 * Whether a run on the model may name the effort. Null (the CLI's own default) always; on a catalog model, only one it
 * takes (effortsFor), so none at all on a model that takes no effort. A model outside the catalog (a run on one since
 * dropped from it, adopted or reviewed again) keeps the effort it was stored with: Orbit has no list to check it against.
 */
export const effortAllowed = (model: string, effort: string | null | undefined): boolean =>
  effort == null || findModel(model) === undefined || effortsFor(model).includes(effort)

/**
 * The effort a run moved onto the model takes in place of one the model does not: the model's own default as its CLI
 * reports it (ModelInfo.defaultEffort) when the model takes it, else its provider's (defaultEffort), else one it takes
 * (medium when it does, else its lowest). None only on a model that takes no effort. Named outright, so the run stores
 * and shows the level it runs at, and the CLI is never left on a level the model refuses.
 */
export function replacementEffort(id: string): string | null {
  const efforts = effortsFor(id)
  const own = findModel(id)?.defaultEffort
  if (own !== undefined && efforts.includes(own)) return own
  return defaultEffort(id) ?? (efforts.includes('medium') ? 'medium' : (efforts[0] ?? null))
}

/** The effort a run on the model names: `effort` when the model takes it (effortAllowed), else replacementEffort. */
export const allowedEffort = (model: string, effort: string | null): string | null =>
  effortAllowed(model, effort) ? effort : replacementEffort(model)

/**
 * Refuses an effort the model does not take (effortAllowed): it would reach the CLI as a value it refuses, or show an
 * effort it never ran.
 */
export function assertEffort(model: string, effort: string | null | undefined): void {
  if (!effortAllowed(model, effort)) throw new Error(`Unknown effort ${effort} for ${model}`)
}

/**
 * Whether Orbit controls a run's settings mid-session: an Orbit run on an agent CLI's catalog model. A session another
 * app started keeps the model, effort and speed that app gave it, a model outside the catalog has nothing to check a
 * change against, and the dot has none to change.
 */
export const controllable = (run: Pick<Run, 'origin' | 'model'>): boolean => run.origin === 'orbit' && isCliProvider(findModel(run.model)?.provider)

/** Whether a run's effort can change mid-session: a controllable run on a model that takes efforts. */
export const effortChangeable = (run: Pick<Run, 'origin' | 'model'>): boolean => controllable(run) && effortsFor(run.model).length > 0

/**
 * The models a run may switch to mid-session (setModel): every catalog model of its own provider, in picker order
 * (top, then More), whether Chad's checklist shows it or not; what a picker offers of them is listedModels' call. None
 * for a run that is not controllable, nor while another app drives its session (isObserved: taking it back reads the
 * model from that app's record). Another provider's model never counts: a session stays with its CLI.
 */
export function switchableModels(run: Pick<Run, 'origin' | 'model' | 'outside'>): string[] {
  const provider = findModel(run.model)?.provider
  if (!controllable(run) || provider === undefined || isObserved(run)) return []
  const { top, more } = inPickerOrder((p) => (p === provider ? providerCatalog(p).filter((m) => !m.retired || m.id === run.model) : []))
  return [...top, ...more]
}

/**
 * Picking a model picks its provider and that model's default effort (defaultEffort). The effort of the choice it was
 * picked from (`from`) carries over within the same provider when the model takes it; one it does not take becomes the
 * model's own default (replacementEffort), named. Fast mode carries over to a model that offers it and drops on one that
 * does not. A run switching model mid-session (setModel) moves to the same.
 */
export function choiceForModel(modelId: string, fast = false, from?: Pick<AgentChoice, 'provider' | 'effort'>): AgentChoice {
  const model = findModel(modelId)
  if (!model) throw new Error(`Unknown model ${modelId}`)
  const carrying = from?.provider === model.provider ? from.effort : null
  const effort = carrying === null ? defaultEffort(model.id) : effortsFor(model.id).includes(carrying) ? carrying : replacementEffort(model.id)
  return { provider: model.provider, model: model.id, effort, fast: fast && supportsFast(model.id) }
}

/** Whether the model offers fast mode; false for a model outside the catalog. */
export const supportsFast = (id: string): boolean => findModel(id)?.fast === true

/**
 * Whether a run's speed can change mid-session, to `to` when given: a controllable run on a model with fast mode. A
 * fast run can always turn it off (`to` false), even on a model the catalog no longer lists with fast mode.
 */
export const speedChangeable = (run: Pick<Run, 'origin' | 'model'> & { fast?: boolean }, to?: boolean): boolean =>
  controllable(run) && (supportsFast(run.model) || (to === false && run.fast === true))

/**
 * What a Claude run hears, once, when a model, speed or effort change cannot relaunch its child yet: it applies after the turn
 * and background jobs end. Shared so the fixture says what main says.
 */
export const SPEED_WAITS =
  'Claude Code keeps its current model, speed and effort until this turn and any background jobs end; what you picked applies to the message after that.'

/** Whether dotted version a is at least b ("2.1.321" against "2.1.319"), part by part. */
export const versionAtLeast = (a: string, b: string): boolean => compareVersions(a.split('.').map(Number), b.split('.').map(Number)) >= 0

/**
 * The Claude Code version fast mode on the model needs when the installed one is older, whether or not that older CLI
 * lists fast mode on it. Null at or past that version (fast mode is then what the CLI reports: supportsFast), for a
 * model with no such version, and when the installed version is unknown (claudeVersion null): a run that asks then
 * hears from the CLI.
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
  dot: { model: DOT_MODEL },
}

/**
 * The model new work on the provider starts on: its DEFAULT_MODEL, unless that is retired (its CLI no longer lists it),
 * then the provider's first current model in providerCatalog order, else DEFAULT_MODEL's all the same.
 */
export function availableDefault(provider: Provider): string {
  const { model } = DEFAULT_MODEL[provider]
  if (!findModel(model)?.retired) return model
  return providerCatalog(provider).find((m) => m.current !== false && !m.retired)?.id ?? model
}

/** The fastest Gemini setup `agy models` lists (2026-12-02), Hydrogen at agy's lowest thought_level: housekeeping's and Tasks'. */
export const GEMINI_FASTEST: { model: string; effort: string } = { model: 'gemini-4-hydrogen', effort: 'low' }

/** The families whose current model tops the picker, in order; a new version takes its family's place. */
const TOP_FAMILIES: readonly (readonly [CliProvider, string])[] = [
  ['claude', 'opus'],
  ['codex', 'sol'],
  ['codex', 'astra'],
]

/** Claude's families listed first under More, in this order, ahead of its others. */
const MORE_FIRST = ['fable', 'sonnet', 'haiku']

/**
 * The models `models` gives each provider, in picker order: on top the current Opus, Sol and Astra, and under More every
 * other, by provider then in providerCatalog order (Claude's current Fable, Sonnet and Haiku first).
 */
function inPickerOrder(models: (provider: CliProvider) => readonly ModelInfo[]): { top: string[]; more: string[] } {
  const top = TOP_FAMILIES.flatMap(([provider, family]) => {
    const model = models(provider).find((m) => m.current !== false && live.family.get(m.id) === family)
    return model ? [model.id] : []
  })
  const rank = (m: ModelInfo) => {
    const i = m.provider === 'claude' ? MORE_FIRST.indexOf(live.family.get(m.id) ?? '') : -1
    return i < 0 ? MORE_FIRST.length : i
  }
  const more = CLI_PROVIDERS.flatMap((provider) =>
    models(provider)
      .filter((m) => !top.includes(m.id))
      .sort((a, b) => Number(a.current === false) - Number(b.current === false) || rank(a) - rank(b))
      .map((m) => m.id),
  )
  return { top, more }
}

/** The picker's rows: each provider's listed models (listedModels: those shown, and `keep`) in picker order. */
export const pickerRows = (shown: Record<string, boolean>, keep?: string): { top: string[]; more: string[] } =>
  inPickerOrder((provider) => listedModels(provider, shown, keep))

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

/** Always an agent CLI: a dot session's second opinion runs on one (Claude when nothing else decides). */
function compareProvider(source: Provider, detected?: DetectedAgents | null): CliProvider {
  if (!detected) return source === 'claude' ? 'codex' : 'claude'
  const others = CLI_PROVIDERS.filter((p) => p !== source)
  const among = (presence: AgentPresence) => others.find((p) => detected[p] === presence)
  const own = isCliProvider(source) ? source : null
  return among('installed') ?? (own && detected[own] === 'installed' ? own : among('unknown')) ?? own ?? 'claude'
}
