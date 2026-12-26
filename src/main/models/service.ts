import { isDeepStrictEqual } from 'node:util'
import { errorMessage } from '../../shared/errors'
import { isRecord, isStrings } from '../../shared/guards'
import { type DiscoveredModels, type ModelInfo, setDiscovered } from '../../shared/models'
import { CLI_PROVIDERS, type CliProvider } from '../../shared/types'
import { writePrivateJson } from '../fsAtomic'
import { readJsonObjectSync } from '../jsonl'
import { createProviderReader } from '../providerReader'

/** How often the models are read again while Orbit is in view: a provider ships a model a few times a year. */
export const MODELS_REFRESH_MS = 24 * 60 * 60_000

export interface ModelServiceDeps {
  /** The providers to read: installed and not hidden. Asked on every refresh, so hiding one takes effect at once. */
  visible(): CliProvider[]
  /**
   * Reads one provider's models. A rejection (or no models at all) keeps that provider's last list; the others are
   * unaffected. The signal aborts when the service stops, so a CLI still running is stopped.
   */
  fetchers: Record<Exclude<CliProvider, 'copilot'>, (signal: AbortSignal) => Promise<ModelInfo[]>>
  /** Where the lists, and when they were last read in full, are saved across launches (`models.json` in the data root). */
  file: string
  /** Called as each read that changed a provider's list lands, once that list is applied and saved. Never after stop. */
  onChange(): void
  /**
   * Whether Chad can see Orbit now (a window shown and not minimized). The daily read skips while he cannot, and
   * resume() catches up when he is back. Always true when not given.
   */
  active?(): boolean
  now?: () => number
}

export interface ModelService {
  /** Copilot lists models on an interactive session. Never launch a session to populate the picker. */
  copilotModels(found: ModelInfo[]): void
  /**
   * The last list of every provider read so far, this launch or a past one, whether shown or hidden and whether or not
   * this launch reads at all (the window's pickers and Settings leave hidden providers out themselves).
   */
  snapshot(): DiscoveredModels
  /**
   * Reads the models again for `providers` (default all) among the visible ones. A provider already being read is not
   * read twice: the call waits on the read in flight. Never rejects.
   */
  refresh(providers?: CliProvider[]): Promise<DiscoveredModels>
  /** The hidden providers changed: a provider just shown is read now. Never rejects. */
  visibilityChanged(): Promise<DiscoveredModels>
  /**
   * Reads every visible provider now when the saved lists were last read in full MODELS_REFRESH_MS ago or longer (or
   * never), else only the visible providers with no saved list; then every MODELS_REFRESH_MS while Orbit is in view
   * (active). A full read counts as done only when one of its own reads answered, so one made offline is tried again.
   */
  start(): void
  /**
   * Orbit came back into view: reads every visible provider when the last full read some provider answered (this
   * launch or a saved one) is MODELS_REFRESH_MS old or older. Does nothing before start or after stop.
   */
  resume(): void
  /**
   * Main learned the installed Claude Code's version (the model menu asked for it), which each later Claude read saves
   * beside its list. When it is not the one Claude's list was read with, Claude is read again, so a model whose fast mode
   * needs the newer version offers it at once: at most once per version per launch, whether that read answers or fails.
   * A report while that read is in flight joins it; one while a read started under an older version is in flight reads
   * once more after it lands. Nothing for null, before start or after stop. Never rejects.
   */
  claudeVersionSeen(version: string | null): Promise<DiscoveredModels>
  /**
   * Stops the timer and aborts the reads in flight (their CLIs are stopped); none lands or makes a change call, and
   * nothing reads again until start. Settles once those reads have settled. Never rejects.
   */
  stop(): Promise<void>
}

/** A saved entry as ModelInfo, or null when it is not one of `provider`'s models. */
function savedModel(provider: CliProvider, v: unknown): ModelInfo | null {
  if (!isRecord(v) || v['provider'] !== provider || typeof v['id'] !== 'string' || !v['id'] || typeof v['label'] !== 'string') return null
  const efforts = v['efforts']
  return {
    id: v['id'],
    provider,
    label: v['label'],
    ...(v['fast'] === true ? { fast: true } : {}),
    ...(typeof v['current'] === 'boolean' ? { current: v['current'] } : {}),
    ...(isStrings(efforts) ? { efforts } : {}),
    ...(typeof v['defaultEffort'] === 'string' && v['defaultEffort'] ? { defaultEffort: v['defaultEffort'] } : {}),
    ...(v['retired'] === true ? { retired: true } : {}),
  }
}

/** What `models.json` holds: each provider's last list, and when the last read of every visible provider started. */
export interface SavedModels {
  lists: DiscoveredModels
  /** Epoch ms; 0 when the file names no time, a time after `now` (a clock set back since), or there is no file. */
  readAt: number
  /** The Claude Code version Claude's list was read with; absent when the file names none. */
  claudeVersion?: string
}

/**
 * The lists saved in `file`: each provider's well-formed entries, an id listed twice kept once (the first), a provider
 * with none left out (so it keeps the built-in list), and when they were last read in full. A missing or unreadable
 * file is nothing saved; a time after `now` counts as never read, so the lists are read again.
 */
export function loadModels(file: string, now = Date.now()): SavedModels {
  let raw: unknown
  try {
    raw = readJsonObjectSync(file)
  } catch {
    raw = null
  }
  if (!isRecord(raw)) return { lists: {}, readAt: 0 }
  const claudeVersion = typeof raw['claudeVersion'] === 'string' && raw['claudeVersion'] ? raw['claudeVersion'] : undefined
  const lists: DiscoveredModels = {}
  for (const p of CLI_PROVIDERS) {
    const ids = new Set<string>()
    const list = (Array.isArray(raw[p]) ? raw[p] : []).flatMap((v: unknown): ModelInfo[] => {
      const model = savedModel(p, v)
      if (!model || ids.has(model.id)) return []
      ids.add(model.id)
      return [model]
    })
    if (list.length > 0) lists[p] = list
  }
  const readAt = typeof raw['readAt'] === 'string' ? Date.parse(raw['readAt']) : NaN
  return { lists, readAt: Number.isNaN(readAt) || readAt > now ? 0 : readAt, ...(claudeVersion ? { claudeVersion } : {}) }
}

/** Whether a read answered: it listed models (a list with none is no answer, never the account losing every model). */
const answered = (outcome: PromiseSettledResult<ModelInfo[]> | undefined): outcome is PromiseFulfilledResult<ModelInfo[]> =>
  outcome?.status === 'fulfilled' && outcome.value.length > 0

/**
 * `found` with every model `last` had that `found` leaves out kept after it, retired and not current: a model a run
 * already uses stays known (findModel) once its provider stops listing it, and is never offered. A retired model that
 * comes back is `found`'s, without the mark.
 */
function withRetired(found: ModelInfo[], last: ModelInfo[] = []): ModelInfo[] {
  const ids = new Set(found.map((m) => m.id))
  return [...found, ...last.filter((m) => !ids.has(m.id)).map((m): ModelInfo => ({ ...m, current: false, retired: true }))]
}

/**
 * Keeps each provider's model list as its CLI gives it, with the models it stopped listing kept as retired: loaded
 * from `file` at creation (and applied to the shared catalog then, before any read), read at start when the saved
 * lists are a day old (start), daily while in view, on Check again and when a provider is shown. Only visible
 * providers are read. Each read that lands publishes its provider at once (catalog, file, change call), so a slow CLI
 * holds back no other. A read that fails or lists nothing keeps the last list and logs why, so the picker always has
 * one: the last discovered, else the built-in. It begins stopped: until start, every refresh is ignored (and for good
 * when this launch reads no CLI in the background, readsUsage), though the saved lists are there from creation.
 */
export function createModelService(deps: ModelServiceDeps): ModelService {
  const now = deps.now ?? Date.now
  const saved = loadModels(deps.file, now())
  let lists = saved.lists
  setDiscovered(lists)
  /** The Claude Code version Claude's list was read with, as saved; undefined when unknown. */
  let claudeListVersion = saved.claudeVersion
  /** The last version reported this launch (claudeVersionSeen); undefined before the first. */
  let reportedClaude: string | undefined
  /** The version reported when the Claude read in flight (or last landed) started: what its list is saved with. */
  let claudeReadWith: string | undefined
  /** Each version's one read this launch (claudeVersionSeen), in flight or settled, keyed by version. */
  const claudeReadFor = new Map<string, Promise<DiscoveredModels>>()
  /** The providers visible as of the last full read, start or visibility change: what visibilityChanged compares against. */
  let shown = new Set<CliProvider>()
  const reader = createProviderReader<ModelInfo[]>({
    fetchers: {
      ...deps.fetchers,
      // No version read of its own (it would start `claude --version`): the list goes with the last version reported.
      claude: (signal) => {
        claudeReadWith = reportedClaude
        return deps.fetchers.claude(signal)
      },
    },
    land: keep,
    readAll: () => void refresh(),
    everyMs: MODELS_REFRESH_MS,
    active: deps.active,
    now,
  })
  /**
   * When the last full read in which some provider answered started: the time saved, and what start and resume go by.
   * A full read where every read failed (offline, say) leaves it, so resume, the next start and the next launch read
   * again.
   */
  reader.lastFullRead = saved.readAt

  /**
   * Holds a provider's new list (with what it stopped listing kept as not current) and, when that changed it, applies
   * it to the catalog, saves it and tells the window, at once. A failed read, or one that listed nothing, keeps the last
   * list and logs why.
   */
  function keep(provider: CliProvider, outcome: PromiseSettledResult<ModelInfo[]>): boolean {
    if (!answered(outcome)) {
      const why = outcome.status === 'rejected' ? errorMessage(outcome.reason) : 'it listed no models'
      console.warn(`[orbit] could not read ${provider}'s models; keeping the last list: ${why}`)
      return false
    }
    const next = withRetired(outcome.value, lists[provider])
    const versionChanged = provider === 'claude' && claudeListVersion !== claudeReadWith
    if (provider === 'claude') claudeListVersion = claudeReadWith
    if (isDeepStrictEqual(lists[provider], next)) {
      if (versionChanged) save()
      return false
    }
    lists = { ...lists, [provider]: next }
    setDiscovered(lists)
    save()
    deps.onChange()
    return true
  }

  function save(): void {
    const readAt = reader.lastFullRead
    try {
      writePrivateJson(deps.file, {
        ...(readAt ? { readAt: new Date(readAt).toISOString() } : {}),
        ...(claudeListVersion ? { claudeVersion: claudeListVersion } : {}),
        ...lists,
      })
    } catch (err) {
      console.warn(`[orbit] could not save the model lists: ${errorMessage(err)}`)
    }
  }

  /**
   * Reads these providers (each publishes as it lands, keep). A full read that one of its own reads answered then
   * saves when it started; one where every read failed saves nothing, so it is tried again.
   */
  async function readAll(providers: CliProvider[], full = false): Promise<void> {
    const startedAt = now()
    const { outcomes } = await reader.read(providers)
    if (!full || reader.stopped || !Object.values(outcomes).some(answered)) return
    reader.lastFullRead = startedAt
    save()
  }

  async function refresh(providers?: CliProvider[]): Promise<DiscoveredModels> {
    const visible = deps.visible()
    if (!providers && !reader.stopped) shown = new Set(visible)
    await readAll((providers ?? CLI_PROVIDERS).filter((p) => visible.includes(p)), !providers)
    return lists
  }

  async function visibilityChanged(): Promise<DiscoveredModels> {
    const visible = deps.visible()
    const added = visible.filter((p) => !shown.has(p))
    shown = new Set(visible)
    await readAll(added)
    return lists
  }

  function start(): void {
    reader.start()
    if (now() - reader.lastFullRead >= MODELS_REFRESH_MS) {
      void refresh()
      return
    }
    const visible = deps.visible()
    shown = new Set(visible)
    void readAll(visible.filter((p) => !lists[p]))
    // No version check here: reading it would start `claude --version` on every launch. A newer Claude Code shows up
    // when the model menu reads the version (claudeVersionSeen), which is when its models matter.
  }

  async function claudeVersionSeen(version: string | null): Promise<DiscoveredModels> {
    if (reader.stopped || !version) return lists
    reportedClaude = version
    if (version === claudeListVersion) return lists
    const pending = claudeReadFor.get(version)
    if (pending) return pending.then(() => lists)
    // Starts a read under this version, or joins the one in flight; one started under an older version is followed by
    // one more, which reads under this one.
    const read = refresh(['claude']).then((found) => (claudeReadWith === version ? found : refresh(['claude'])))
    claudeReadFor.set(version, read)
    return read
  }

  function copilotModels(found: ModelInfo[]): void {
    const choices = found.filter(m => m.provider === 'copilot' && m.id.startsWith('copilot:'))
    keep('copilot', { status: 'fulfilled', value: [{ id: 'copilot-default', provider: 'copilot', label: 'Copilot default' }, ...choices] })
  }

  return { copilotModels, snapshot: () => lists, refresh, visibilityChanged, start, claudeVersionSeen, resume: () => reader.resume(), stop: () => reader.stop() }
}
