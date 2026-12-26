import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { VoiceStart } from '../views'
import { allowedEffort, availableDefault, choiceForModel, findModel, modelLabel, modelRoute, visibleChoice, startingChoice, supportsFast } from '../../shared/models'
import { foundMissing, isHiddenProvider, type AgentDefault } from '../../shared/agents'
import { isCliProvider, type AgentChoice, type OrbitBridge, type Provider } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import { useModels } from '../state/useModels'
import { useOpenRouter } from '../state/useOpenRouter'

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', copilot: 'Copilot', dot: 'dot' }

/** Model names can overlap with direct Claude or Codex sessions. */
export function pickerModelLabel(id: string, provider?: Provider): string {
  const label = modelLabel(id, provider)
  if (id === 'copilot-default') return label
  return provider === 'copilot' || id.startsWith('copilot:') ? `${label.replace(/^copilot:/, '')} (Copilot)` : label
}

/**
 * What a new session starts on now (startingChoice): the preferred agent and the Settings default (useAgents), read again
 * when the catalog changes (useModels), since a default saved on a model only discovery lists starts there once main has
 * listed it. The same object until one of those changes.
 */
export function useStartingChoice(): AgentChoice {
  const { version } = useModels()
  const { preferred, saved } = useAgents()
  return useShownChoice(useMemo(() => startingChoice(preferred, saved), [preferred, saved, version]))
}

/**
 * What a new session or run starts on: the choice, unless its provider is hidden (`hidden`, in effect), when it is the
 * preferred agent's starting model (startingChoice) instead, its effort and speed carried as a pick carries them
 * (choiceForModel), so nothing new starts on a provider Chad hid. A model on OpenRouter is OpenRouter's to show, whether
 * or not its engine's provider is hidden: it stays while OpenRouter is offered, and while it is not (`routeOff`: its key
 * removed, or Show off) gives way to its engine's available default, read as any choice on that provider then is.
 * Existing runs are never passed through here: they keep their provider.
 */
export function shownChoice(choice: AgentChoice, hidden: readonly Provider[], preferred: Provider, saved: AgentDefault | null, routeOff = false): AgentChoice {
  // Off OpenRouter while it is not offered: the engine's available default (the preferred agent's own start too).
  const offRoute = (c: AgentChoice): AgentChoice =>
    routeOff && modelRoute(c.model, c.provider) ? choiceForModel(availableDefault(c.provider), c.fast, c, c.provider) : c
  if (modelRoute(choice.model, choice.provider) && !routeOff) return choice
  const shown = offRoute(choice)
  return hidden.includes(shown.provider) ? offRoute(choiceForModel(startingChoice(preferred, saved).model, shown.fast, shown, preferred)) : shown
}

/**
 * The choice as the catalog has it now: a retired model (its CLI no longer lists it, such as a New run after a run on
 * one) goes to its provider's available default (availableDefault) at the effort and speed that follow it
 * (choiceForModel), an effort its model no longer takes goes to the model's default (allowedEffort), and Fast goes off
 * on a model that no longer offers it, so a choice picked before discovery changed the model never reaches main as one
 * it refuses. Unchanged, the same object.
 */
export function fitChoice(choice: AgentChoice): AgentChoice {
  if (findModel(choice.model, choice.provider)?.retired) return choiceForModel(availableDefault(choice.provider), choice.fast, choice, choice.provider)
  const effort = allowedEffort(choice.model, choice.effort, choice.provider)
  const fast = choice.fast && supportsFast(choice.model, choice.provider)
  return effort === choice.effort && fast === choice.fast ? choice : { ...choice, effort, fast }
}

/**
 * The choice as shown (shownChoice), read against the hidden set and preferred agent in effect (useAgents), and fitted
 * to the catalog (fitChoice); OpenRouter counts as not offered only once its status is read. A catalog change
 * (useModels) renders the caller again, so a choice it builds from the catalog (choiceForModel), or one picked before
 * the change, is read again on the models main discovered.
 */
export function useShownChoice(choice: AgentChoice, keepProvider = false): AgentChoice {
  const { shown, version } = useModels()
  const { hidden, preferred, saved, detected } = useAgents()
  const openRouter = useOpenRouter()
  const routeOff = openRouter.status !== null && !openRouter.offered
  // eslint-disable-next-line react-hooks/exhaustive-deps -- version stands for the catalog read by findModel and fitChoice.
  return useMemo(() => {
    const available = fitChoice(shownChoice(choice, hidden, preferred, saved, routeOff))
    return keepProvider ? available : visibleChoice(available, shown, provider =>
      !isHiddenProvider(hidden, provider) && !foundMissing(detected, provider))
  }, [choice, hidden, preferred, saved, detected, shown, version, keepProvider, routeOff])
}

/** Whether a session started from a composer opens its thread ('open', the default) or stays where Chad is ('stay'). */
export const OPEN_STARTED_KEY = 'composer.openStarted'
export const OPEN = 'open'
export const STAY = 'stay'

export async function opensStarted(settings: OrbitBridge['settings']): Promise<boolean> {
  return (await settings.get(OPEN_STARTED_KEY)) !== STAY
}

/** A spoken start always opens. Other starts share one preference read until Settings changes it.
 * A failed read still rejects the send and is retried on the next attempt. */
export function useOpensStarted(bridge: OrbitBridge) {
  const cached = useRef<Promise<boolean>>()
  useEffect(() => {
    cached.current = undefined
    return bridge.onChange(event => {
      if (event.kind === 'settings' && (event.key === undefined || event.key === OPEN_STARTED_KEY)) cached.current = undefined
    })
  }, [bridge])
  return useCallback((voice?: VoiceStart) => {
    if (voice) return true
    if (!cached.current) {
      const reading = opensStarted(bridge.settings)
      cached.current = reading
      void reading.catch(() => { if (cached.current === reading) cached.current = undefined })
    }
    return cached.current
  }, [bridge])
}

/** A host-acknowledged start whose view is still settling. Navigation reports its own errors. */
export class StartedNavigation {
  constructor(readonly settled: Promise<void>) {}
}
