import { onUnlessOff } from './onOff'
import type { SettingKey } from './settingKeys'

/**
 * The providers with an approval hook for sessions Orbit does not drive. Gemini has none: its outside sessions are
 * not listed in v1, so nothing of it is installed, forwarded or answered.
 */
export const HOOK_PROVIDERS = ['claude', 'codex'] as const
export type HookProvider = (typeof HOOK_PROVIDERS)[number]

/** Whether a value names a provider with an approval hook. */
export const isHookProvider = (value: unknown): value is HookProvider => HOOK_PROVIDERS.includes(value as HookProvider)

/** The setting for each provider's approval hook in its user settings: 'on' or 'off'. Unset means on. */
export const APPROVAL_HOOK_KEYS: Record<HookProvider, SettingKey> = { claude: 'claude.approval_hook', codex: 'codex.approval_hook' }

/** Whether the approval hook should be installed for this stored value: anything but 'off' is on. */
export const approvalHookOn = onUnlessOff

/**
 * Orbit's hook in the provider's user settings: there, not there, or the file could not be read (left untouched).
 * 'needs_trust': there, but Codex has no trust recorded for it yet, so it will not run until Chad approves it once in
 * Codex Settings > Hooks.
 */
export type ApprovalHookState = 'installed' | 'absent' | 'unreadable' | 'needs_trust'

/** What the Settings page shows under the toggle: the hook's state and the settings file, with ~ for home. */
export interface ApprovalHookInfo {
  state: ApprovalHookState
  path: string
}
