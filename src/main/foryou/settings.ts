import type { DatabaseSync } from 'node:sqlite'
import type { DetectedAgents } from '../../shared/agents'
import {
  FOR_YOU_MODE_KEY,
  FOR_YOU_MODEL_KEY,
  FOR_YOU_PROVIDER_KEY,
  type ForYouMode,
  type ForYouProvider,
  forYouChoice,
  forYouMode,
  isForYouProvider,
} from '../../shared/foryou'
import { readPreferredAgent } from '../agents'
import { getSetting, setSetting } from '../store/settings'

export interface ForYouSettings {
  mode: ForYouMode
  provider: ForYouProvider
  model: string
}

/** The For You mode as stored, the default when unset or unknown: the one read the queue and the poll make. */
export function readForYouMode(db: DatabaseSync): ForYouMode {
  return forYouMode(getSetting(db, FOR_YOU_MODE_KEY))
}

/** The mode, and the provider and model For You runs on (forYouChoice against `detected`, the latest detection). */
export function readForYouSettings(db: DatabaseSync, detected: DetectedAgents | null = null): ForYouSettings {
  const stored = { provider: getSetting(db, FOR_YOU_PROVIDER_KEY), model: getSetting(db, FOR_YOU_MODEL_KEY) }
  const { provider, model } = forYouChoice(stored, readPreferredAgent(db, detected), detected)
  return { mode: readForYouMode(db), provider, model }
}

/**
 * Stores the provider For You first ran on, when none is stored, so a later change of the preferred agent does not
 * move the session to another provider on its own. The model stays derived until Chad picks one.
 */
export function pinForYouProvider(db: DatabaseSync, provider: ForYouProvider): void {
  if (!isForYouProvider(getSetting(db, FOR_YOU_PROVIDER_KEY))) setSetting(db, FOR_YOU_PROVIDER_KEY, provider)
}
