import type { DatabaseSync } from 'node:sqlite'
import { AGENT_PREFERRED_KEY, backgroundAgent, defaultAgent, HIDDEN_KEY, type DetectedAgents } from '../../shared/agents'
import {
  FOR_YOU_MODE_KEY,
  FOR_YOU_MODEL_KEY,
  FOR_YOU_PROVIDER_KEY,
  type ForYouChoice,
  type ForYouMode,
  type ForYouProvider,
  forYouChoice,
  forYouMode,
} from '../../shared/foryou'
import { isCliProvider } from '../../shared/types'
import { getSetting, setSetting } from '../store/settings'

export type ForYouSettings = Pick<ForYouChoice, 'provider' | 'model'> & { mode: ForYouMode }

/** The Tasks mode as stored, the default when unset or unknown: the one read the queue and the poll make. */
export function readForYouMode(db: DatabaseSync): ForYouMode {
  return forYouMode(getSetting(db, FOR_YOU_MODE_KEY))
}

/** The mode, and the provider and model Tasks runs on (forYouChoice against `detected`, the latest detection). */
export function readForYouSettings(db: DatabaseSync, detected: DetectedAgents | null = null): ForYouSettings {
  const stored = { provider: getSetting(db, FOR_YOU_PROVIDER_KEY), model: getSetting(db, FOR_YOU_MODEL_KEY) }
  const preference = getSetting(db, AGENT_PREFERRED_KEY)
  const preferred = backgroundAgent(preference, defaultAgent(getSetting(db, HIDDEN_KEY), preference, detected))
  const { provider, model } = forYouChoice(stored, preferred, detected)
  return { mode: readForYouMode(db), provider, model }
}

/**
 * Stores the provider Tasks first ran on, when none is stored, so a later change of the preferred agent does not
 * move the session to another provider on its own. The model stays derived until Chad picks one.
 */
export function pinForYouProvider(db: DatabaseSync, provider: ForYouProvider): void {
  if (!isCliProvider(getSetting(db, FOR_YOU_PROVIDER_KEY))) setSetting(db, FOR_YOU_PROVIDER_KEY, provider)
}
