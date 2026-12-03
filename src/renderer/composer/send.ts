import { withImages } from '../../shared/attachments'
import type { VoiceStart } from '../views'
import type { Attachment } from '../../shared/attachments'
import { DEFAULT_MODEL, findModel, supportsFast } from '../../shared/models'
import { UNKNOWN_MODEL } from '../../shared/outside'
import type { AgentChoice, Goal, HandoffRequest, OrbitBridge, Provider, Run } from '../../shared/types'

/** Where a composer message goes: the last run, or an explicitly requested new run (with a previewed handoff). */
export type SendAction =
  | { kind: 'continue'; runId: string }
  | ({ kind: 'start'; handoff?: HandoffRequest } & AgentChoice)

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }

/** A new session's starting choice: the preferred agent on its default model, at standard speed unless `fast`. */
export const newSessionChoice = (preferred: Provider, fast = false): AgentChoice => choiceForModel(DEFAULT_MODEL[preferred].model, fast)

/**
 * The last run's provider, model and speed, else a new session's choice (newSessionChoice). An outside session's model
 * is unknown: its provider's default stands in, the model Orbit continues it on.
 */
export function initialChoice(lastRun: Run | null, preferred: Provider): AgentChoice {
  if (lastRun?.model === UNKNOWN_MODEL) return choiceForModel(DEFAULT_MODEL[lastRun.provider].model)
  if (lastRun) return { provider: lastRun.provider, model: lastRun.model, effort: lastRun.effort, fast: lastRun.fast }
  return newSessionChoice(preferred)
}

/**
 * Picking a model picks its provider and that provider's default effort. Fast mode carries over to a model that offers
 * it and drops on one that does not.
 */
export function choiceForModel(modelId: string, fast = false): AgentChoice {
  const model = findModel(modelId)
  if (!model) throw new Error(`Unknown model ${modelId}`)
  const defaults = DEFAULT_MODEL[model.provider]
  return { provider: model.provider, model: model.id, effort: defaults.effort ?? null, fast: fast && supportsFast(model.id) }
}

/**
 * Delivers a composer message with its attached files (empty when none). Only an explicit start action reaches
 * runs.start; main picks the folder.
 */
export async function sendMessage(runs: OrbitBridge['runs'], goal: Goal, action: SendAction, text: string, images: Attachment[]): Promise<void> {
  if (action.kind === 'continue') {
    await runs.continue(action.runId, text, images)
    return
  }
  const { kind: _kind, provider, handoff, ...choice } = action
  await runs.start(goal.id, provider, text, { ...choice, ...(handoff ? { handoff } : {}), ...withImages(images) })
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
