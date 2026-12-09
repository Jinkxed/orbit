import { useMemo } from 'react'
import type { VoiceStart } from '../views'
import { allowedEffort, availableDefault, choiceForModel, findModel, startingChoice, supportsFast } from '../../shared/models'
import type { AgentDefault } from '../../shared/agents'
import type { AgentChoice, OrbitBridge, Provider } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', dot: 'dot' }

/**
 * What a new session starts on now (startingChoice): the preferred agent and the Settings default (useAgents), read again
 * when the catalog changes (useModels), since a default saved on a model only discovery lists starts there once main has
 * listed it. The same object until one of those changes.
 */
export function useStartingChoice(): AgentChoice {
  const { version } = useModels()
  const { preferred, saved } = useAgents()
  return useMemo(() => startingChoice(preferred, saved), [preferred, saved, version])
}

/**
 * What a new session or run starts on: the choice, unless its provider is hidden (`hidden`, in effect), when it is the
 * preferred agent's starting model (startingChoice) instead, its effort and speed carried as a pick carries them
 * (choiceForModel), so nothing new starts on a provider Chad hid. Existing runs are never passed through here: they keep
 * their provider.
 */
export const shownChoice = (choice: AgentChoice, hidden: readonly Provider[], preferred: Provider, saved: AgentDefault | null): AgentChoice =>
  hidden.includes(choice.provider) ? choiceForModel(startingChoice(preferred, saved).model, choice.fast, choice) : choice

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
  const { hidden, preferred, saved } = useAgents()
  return fitChoice(shownChoice(choice, hidden, preferred, saved))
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
