import type { Provider } from './types'
import type { WindowSettingKey } from './settingKeys'

/**
 * The providers whose sessions Orbit can open to their maker's phone app: Claude (Remote Control, to the
 * Claude app and claude.ai/code) and Codex (remote control, to the ChatGPT app's Codex tab). Gemini has none Orbit can
 * reach: agy's ACP server, which Orbit runs, takes no remote control.
 */
export const REMOTE_CONTROL_PROVIDERS = ['claude', 'codex'] as const satisfies readonly Provider[]
export type RemoteControlProvider = (typeof REMOTE_CONTROL_PROVIDERS)[number]

/**
 * Whether a provider's sessions are reachable from the phone, per provider: 'on' or 'off'. Off unless turned on
 * (offUnlessOn): while it is on, the provider keeps the session's conversation on its servers so the phone can show it,
 * so Chad opts in, never the default.
 */
export const REMOTE_CONTROL_KEYS: Record<RemoteControlProvider, WindowSettingKey> = {
  claude: 'claude.remoteControl',
  codex: 'codex.remoteControl',
}

/** Whether a value names a provider whose sessions Orbit can open to the phone. */
export const isRemoteControlProvider = (value: unknown): value is RemoteControlProvider =>
  REMOTE_CONTROL_PROVIDERS.includes(value as RemoteControlProvider)

/**
 * Where a provider's phone connection stands, for its line in Settings > Providers.
 *
 * - off: the setting is off (or unset).
 * - unavailable: the account or the installed CLI cannot do it (Claude's initialize answers remote_control_available
 *   false; Codex is not installed); `reason` says why, one sentence.
 * - on: Claude, whose every session connects on its own: new and running sessions connect.
 * - connecting / connected: Codex's one connection for this Mac, as Orbit's Codex server reports it.
 * - in-use: Codex only. Another app holds this Mac's one Codex phone connection (ChatGPT answers Orbit's server 409
 *   "Remote app server already online"), most often the ChatGPT app with Control this Mac on. Orbit's server keeps
 *   asking and takes it once it is free.
 * - error: anything else that stopped it; `reason` says what, one sentence.
 */
export type RemoteControlStatus =
  | { state: 'off' }
  | { state: 'unavailable'; reason: string }
  | { state: 'on' }
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'in-use' }
  | { state: 'error'; reason: string }

/** A short-lived code for pairing a phone with this Mac's Codex (remoteControl/pairing/start's manual code). */
export interface RemoteControlPairing {
  /** The code Chad types into the ChatGPT app. */
  code: string
  /** When it stops working, ISO. */
  expiresAt: string
}

/** The phones paired with this Mac's Codex: how many, so the line can offer pairing only when there are none. */
export interface RemoteControlDevices {
  paired: number
}
