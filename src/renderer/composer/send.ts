import { withImages } from '../../shared/attachments'
import type { VoiceStart } from '../views'
import type { Attachment } from '../../shared/attachments'
import { DEFAULT_MODEL, defaultEffort, effortsFor, findModel, supportsFast } from '../../shared/models'
import { UNKNOWN_MODEL } from '../../shared/outside'
import type { AgentChoice, Goal, HandoffRequest, OrbitBridge, Provider, Run } from '../../shared/types'
import { useAgents } from '../state/useAgents'

/** Where a composer message goes: the last run, or an explicitly requested new run (with a previewed handoff). */
export type SendAction =
  | { kind: 'continue'; runId: string }
  | ({ kind: 'start'; handoff?: HandoffRequest } & AgentChoice)

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }

/** A new session's starting choice: the preferred agent on its default model and effort, at standard speed unless `fast`. */
export const newSessionChoice = (preferred: Provider, fast = false): AgentChoice => choiceForModel(DEFAULT_MODEL[preferred].model, fast)

/**
 * What a new session or run starts on: the choice, unless its provider is hidden (`hidden`, in effect), when it is the
 * preferred agent's (newSessionChoice) instead, so nothing new starts on a provider Chad hid. Existing runs are never
 * passed through here: they keep their provider.
 */
export const shownChoice = (choice: AgentChoice, hidden: readonly Provider[], preferred: Provider): AgentChoice =>
  hidden.includes(choice.provider) ? newSessionChoice(preferred, choice.fast) : choice

/** The choice as shown (shownChoice), read against the hidden set and preferred agent in effect (useAgents). */
export function useShownChoice(choice: AgentChoice): AgentChoice {
  const { hidden, preferred } = useAgents()
  return shownChoice(choice, hidden, preferred)
}

/**
 * The last run's provider, model, effort and speed, else a new session's choice (newSessionChoice). An outside
 * session's model is unknown: its provider's default stands in, the model Orbit continues it on.
 */
export function initialChoice(lastRun: Run | null, preferred: Provider): AgentChoice {
  if (lastRun?.model === UNKNOWN_MODEL) return choiceForModel(DEFAULT_MODEL[lastRun.provider].model)
  if (lastRun) return continueChoice(lastRun)
  return newSessionChoice(preferred)
}

/**
 * What continuing the run runs on: its own model, effort and speed. An outside session's model is unknown: its
 * provider's default stands in (the model Orbit continues it on), at the session's own effort, which Orbit names none
 * of.
 */
export function continueChoice(run: Run): AgentChoice {
  const model = run.model === UNKNOWN_MODEL ? DEFAULT_MODEL[run.provider].model : run.model
  return { provider: run.provider, model, effort: run.effort, fast: run.fast }
}

/**
 * Picking a model picks its provider and that model's default effort (defaultEffort). The effort of the choice it was
 * picked from (`from`) carries over within the same provider when the model takes it. Fast mode carries over to a model
 * that offers it and drops on one that does not.
 */
export function choiceForModel(modelId: string, fast = false, from?: Pick<AgentChoice, 'provider' | 'effort'>): AgentChoice {
  const model = findModel(modelId)
  if (!model) throw new Error(`Unknown model ${modelId}`)
  const carried = from?.provider === model.provider && from.effort !== null && effortsFor(model.id).includes(from.effort)
  return { provider: model.provider, model: model.id, effort: carried ? from.effort : defaultEffort(model.id), fast: fast && supportsFast(model.id) }
}

/**
 * Delivers a composer message with its attached files (empty when none), naming the `/` menu command it completed if
 * any. Only an explicit start action reaches runs.start; main picks the folder.
 */
export async function sendMessage(runs: OrbitBridge['runs'], goal: Goal, action: SendAction, text: string, images: Attachment[], command?: string): Promise<void> {
  if (action.kind === 'continue') {
    await (command === undefined ? runs.continue(action.runId, text, images) : runs.continue(action.runId, text, images, command))
    return
  }
  const { kind: _kind, provider, handoff, ...choice } = action
  await runs.start(goal.id, provider, text, { ...choice, ...(handoff ? { handoff } : {}), ...withImages(images), ...(command === undefined ? {} : { command }) })
}

/** Whether a session started from a composer opens its thread ('open', the default) or stays where Chad is ('stay'). */
export const OPEN_STARTED_KEY = 'composer.openStarted'
export const OPEN = 'open'
export const STAY = 'stay'

/**
 * Read at each start, so a change in Settings applies to the next send. A failed read rejects the send, saying why. A
 * session started by voice (`voice`) opens whatever Settings say: its voice carries on in its thread.
 */
export async function opensStarted(settings: OrbitBridge['settings'], voice?: VoiceStart): Promise<boolean> {
  return voice !== undefined || (await settings.get(OPEN_STARTED_KEY)) !== STAY
}
