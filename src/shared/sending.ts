import { AGENT_PREFERRED_KEY, backgroundAgent, type Company, COMPANY_OF, defaultAgent, type DetectedAgents, everyAgent, HIDDEN_KEY, ONBOARDED_KEY, ONBOARDING_PENDING_KEY, parseHidden, wasOnboarded, withHidden } from './agents'
import { DOT_ENABLED_KEY, DOT_UPDATES_KEY, dotUpdatesOn } from './dot'
import { FOR_YOU_MODE_KEY, FOR_YOU_PROVIDER_KEY, forYouChoice, forYouMode } from './foryou'
import { HOUSEKEEPING_KEY, housekeepingChoice } from './housekeeping'
import { offUnlessOn, onUnlessOff } from './onOff'
import { REMOTE_CONTROL_KEYS } from './remoteControl'
import type { SettingKey } from './settingKeys'
import type { CliProvider } from './types'

/** The settings that decide which company Orbit sends session content to: each a key of SENDING. */
export type SendingId = 'claudeRemoteControl' | 'codexRemoteControl' | 'dotUpdates' | 'housekeeping' | 'tasks'

export type { Company }

/** The Settings pages where a sending setting is turned off, by their section in Settings. */
export type SendingSection = 'general' | 'providers' | 'for-you' | 'experimental'

/** What a sending setting is read from: the settings as stored, and the agents the last detection found. */
export interface SendingContext {
  get(key: SettingKey): string | null
  detected: DetectedAgents | null
}

/** What a sending setting sends, to which company, and how Orbit tells someone that company changed. */
export interface Sending {
  /** The settings it is read from: a write to one of them can change where it sends. */
  keys: readonly SettingKey[]
  /** The company it sends session content to as the settings stand; null while it sends none. */
  to(ctx: SendingContext): Company | null
  /**
   * Only once setup is finished: before then, what follows the default agent follows the agent setup picks, a default
   * install's own choice, never a change to tell anyone of.
   */
  afterSetup?: true
  /** The notice: what changed, then what is sent, to whom, and where it is turned off. */
  notice(to: Company): { title: string; body: string }
  section: SendingSection
}

/** Whether setup was finished (wasOnboarded), from the settings as stored. */
export const setupDone = (get: SendingContext['get']): boolean =>
  wasOnboarded(get(ONBOARDED_KEY), get(AGENT_PREFERRED_KEY), get(ONBOARDING_PENDING_KEY))

/**
 * The detection with hidden providers read as missing, as housekeeping and Tasks decide from it. Before one finishes,
 * the hidden ones read as missing and the rest as not yet known: what the first detection will find of the hidden ones,
 * so hiding the default agent then is told as the change it becomes once detection lands.
 */
function shown(ctx: SendingContext): DetectedAgents {
  const hidden = parseHidden(ctx.get(HIDDEN_KEY))
  if (ctx.detected) return withHidden(ctx.detected, hidden)
  const found = everyAgent('unknown')
  for (const p of hidden) found[p] = 'missing'
  return found
}

/** The agent a surface with no stored agent of its own follows (defaultAgent, as main's readPreferredAgent reads it). */
function preferred(ctx: SendingContext): CliProvider {
  const stored = ctx.get(AGENT_PREFERRED_KEY)
  return backgroundAgent(stored, defaultAgent(ctx.get(HIDDEN_KEY), stored, shown(ctx)))
}

/** The keys that move the default agent, which housekeeping and Tasks follow while no agent of their own is stored. */
const DEFAULT_AGENT_KEYS = [AGENT_PREFERRED_KEY, HIDDEN_KEY] as const

/**
 * The settings that make Orbit send session content to a company beyond the session's own model call. A notice is
 * posted when a write, by whatever path, moves one to a company it was not sending to (store/settings.ts): never when
 * it was already sending there, and never when it stops.
 *
 * Housekeeping and Tasks are global, so the company that runs a session cannot be known as they are set: each sends
 * every session's content, whichever provider runs it, to one company, so a change of that company is told. Suggested
 * replies go to housekeeping's company, which already has the same turn's text, so they never change where it goes.
 * Live voice runs only on Codex sessions, through OpenAI, their own provider; spoken replies and dictation stay on the
 * Mac.
 */
export const SENDING: Record<SendingId, Sending> = {
  claudeRemoteControl: {
    keys: [REMOTE_CONTROL_KEYS.claude],
    to: ({ get }) => (offUnlessOn(get(REMOTE_CONTROL_KEYS.claude)) ? 'Anthropic' : null),
    notice: () => ({
      title: 'Claude remote control is on',
      body: "Anthropic now keeps your Claude sessions' conversations on its servers so the Claude app can show them. Turn it off in Settings > Providers.",
    }),
    section: 'providers',
  },
  codexRemoteControl: {
    keys: [REMOTE_CONTROL_KEYS.codex],
    to: ({ get }) => (offUnlessOn(get(REMOTE_CONTROL_KEYS.codex)) ? 'OpenAI' : null),
    notice: () => ({
      title: 'Codex remote control is on',
      body: "OpenAI now keeps your Codex sessions' conversations on its servers so the ChatGPT app can show them. Turn it off in Settings > Providers.",
    }),
    section: 'providers',
  },
  // The dot is on unless turned off (on when one is found), and so are its updates: both must be on for Orbit to send.
  dotUpdates: {
    keys: [DOT_ENABLED_KEY, DOT_UPDATES_KEY],
    to: ({ get }) => (onUnlessOff(get(DOT_ENABLED_KEY)) && dotUpdatesOn(get(DOT_UPDATES_KEY)) ? 'OpenAI' : null),
    notice: () => ({
      title: 'Updates to your dot are on',
      body: 'Orbit now tells your ChatGPT dot, through OpenAI, which sessions need you or are done, by title, and the text of new agent tasks. Turn it off in Settings > Experimental.',
    }),
    section: 'experimental',
  },
  // The backend that runs (housekeepingChoice, as main's housekeeperFromSettings reads it); none while off.
  housekeeping: {
    keys: [HOUSEKEEPING_KEY, ...DEFAULT_AGENT_KEYS],
    to: (ctx) => {
      const runs = housekeepingChoice(ctx.get(HOUSEKEEPING_KEY), preferred(ctx), shown(ctx)).runs
      return runs && COMPANY_OF[runs]
    },
    afterSetup: true,
    notice: (to) => ({
      title: `Housekeeping now uses ${to}`,
      body: `${to} now gets each session's request and latest answer, whichever provider runs it, to write titles and spot what needs you. Turn it off in Settings > General.`,
    }),
    section: 'general',
  },
  // The provider Tasks runs on (forYouChoice, as main's readForYouSettings reads it); none while its mode is off.
  tasks: {
    keys: [FOR_YOU_MODE_KEY, FOR_YOU_PROVIDER_KEY, ...DEFAULT_AGENT_KEYS],
    to: (ctx) => {
      if (forYouMode(ctx.get(FOR_YOU_MODE_KEY)) === 'off') return null
      const { provider } = forYouChoice({ provider: ctx.get(FOR_YOU_PROVIDER_KEY), model: null }, preferred(ctx), shown(ctx))
      return provider && COMPANY_OF[provider]
    },
    afterSetup: true,
    notice: (to) => ({
      title: `Tasks now uses ${to}`,
      body: `${to} now gets each session's final answer, title and folder when a turn ends, whichever provider runs it, to keep your task list. Turn it off in Settings > Tasks.`,
    }),
    section: 'for-you',
  },
}

const SENDING_BY_KEY = new Map<string, SendingId[]>()
for (const [id, sending] of Object.entries(SENDING) as [SendingId, Sending][]) {
  for (const key of sending.keys) SENDING_BY_KEY.set(key, [...(SENDING_BY_KEY.get(key) ?? []), id])
}

/** The sending settings `key` is read by (a key can move more than one: the default agent moves housekeeping and Tasks). */
export const sendingsOf = (key: string): readonly SendingId[] => SENDING_BY_KEY.get(key) ?? []

/** Whether a stored value names a sending setting (a notice row's `sending`). */
export const isSendingId = (v: unknown): v is SendingId => typeof v === 'string' && Object.hasOwn(SENDING, v)
