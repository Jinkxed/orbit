import type { VoiceStart } from '../views'
import { allowedEffort, availableDefault, choiceForModel, DEFAULT_MODEL, findModel, supportsFast } from '../../shared/models'
import type { AgentChoice, OrbitBridge, Provider } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', dot: 'dot' }

/** A new session's starting choice: the preferred agent on its default model and effort, at standard speed unless `fast`. */
export const newSessionChoice = (preferred: Provider, fast = false): AgentChoice => choiceForModel(DEFAULT_MODEL[preferred].model, fast)

/**
 * What a new session or run starts on: the choice, unless its provider is hidden (`hidden`, in effect), when it is the
 * preferred agent's default model instead, its effort and speed carried as a pick carries them (choiceForModel), so
 * nothing new starts on a provider Chad hid. Existing runs are never passed through here: they keep their provider.
 */
export const shownChoice = (choice: AgentChoice, hidden: readonly Provider[], preferred: Provider): AgentChoice =>
  hidden.includes(choice.provider) ? choiceForModel(DEFAULT_MODEL[preferred].model, choice.fast, choice) : choice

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
 * catalog (choiceForModel), or one picked before the change, is read again on the models main discovered.
 */
export function useShownChoice(choice: AgentChoice): AgentChoice {
  useModels()
  const { hidden, preferred } = useAgents()
  return fitChoice(shownChoice(choice, hidden, preferred))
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
