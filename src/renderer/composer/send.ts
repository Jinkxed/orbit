import { withImages } from '../../shared/attachments'
import type { VoiceStart } from '../views'
import type { Attachment } from '../../shared/attachments'
import { allowedEffort, availableDefault, choiceForModel, DEFAULT_MODEL, findModel, supportsFast } from '../../shared/models'
import { UNKNOWN_MODEL } from '../../shared/outside'
import type { AgentChoice, Goal, HandoffRequest, OrbitBridge, Provider, Run } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'

/** Where a composer message goes: the last run, or an explicitly requested new run (with a previewed handoff). */
export type SendAction =
  | { kind: 'continue'; runId: string }
  | ({ kind: 'start'; handoff?: HandoffRequest } & AgentChoice)

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', dot: 'dot' }

/** A new session's starting choice: the preferred agent on its default model and effort, at standard speed unless `fast`. */
export const newSessionChoice = (preferred: Provider, fast = false): AgentChoice => choiceForModel(DEFAULT_MODEL[preferred].model, fast)

/**
 * What a new session or run starts on: the choice, unless its provider is hidden (`hidden`, in effect), when it is the
 * preferred agent's (newSessionChoice) instead, so nothing new starts on a provider Chad hid. Existing runs are never
 * passed through here: they keep their provider.
 */
export const shownChoice = (choice: AgentChoice, hidden: readonly Provider[], preferred: Provider): AgentChoice =>
  hidden.includes(choice.provider) ? newSessionChoice(preferred, choice.fast) : choice

/**
 * The choice as the catalog has it now: a retired model (its CLI no longer lists it, such as a New run after a run on
 * one) goes to its provider's available default (availableDefault) at the effort and speed that follow it
 * (choiceForModel), an effort its model no longer takes goes to the model's default (allowedEffort), and Fast goes off
 * on a model that no longer offers it, so a choice picked before discovery changed the model never reaches main as one
 * it refuses. Unchanged, the same object.
 */
export function fitChoice(choice: AgentChoice): AgentChoice {
  if (findModel(choice.model)?.retired) return choiceForModel(availableDefault(choice.provider), choice.fast, choice)
  const effort = allowedEffort(choice.model, choice.effort)
  const fast = choice.fast && supportsFast(choice.model)
  return effort === choice.effort && fast === choice.fast ? choice : { ...choice, effort, fast }
}

/**
 * The choice as shown (shownChoice), read against the hidden set and preferred agent in effect (useAgents), and fitted
 * to the catalog (fitChoice). A catalog change (useModels) renders the caller again, so a choice it builds from the
 * catalog (choiceForModel, initialChoice), or one picked before the change, is read again on the models main discovered.
 */
export function useShownChoice(choice: AgentChoice): AgentChoice {
  useModels()
  const { hidden, preferred } = useAgents()
  return fitChoice(shownChoice(choice, hidden, preferred))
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
 * of. A stored effort the model does not take (effortAllowed: any, on a model that takes none) gives way to the model's
 * default, so a new run from it never names one the CLI refuses.
 */
export function continueChoice(run: Run): AgentChoice {
  const model = run.model === UNKNOWN_MODEL ? DEFAULT_MODEL[run.provider].model : run.model
  return { provider: run.provider, model, effort: allowedEffort(model, run.effort), fast: run.fast }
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
