import type { Provider } from './types'
import type { WindowSettingKey } from './settingKeys'

/** The providers whose sessions Orbit can start with Chrome: Claude (`--chrome`) and Codex (the ChatGPT app's browser runtime). */
export const CHROME_PROVIDERS = ['claude', 'codex'] as const satisfies readonly Provider[]
export type ChromeProvider = (typeof CHROME_PROVIDERS)[number]

/** Whether a provider's sessions get Chrome, per provider: 'on' or 'off' (onUnlessOff: unset means on). */
export const CHROME_KEYS: Record<ChromeProvider, WindowSettingKey> = { claude: 'claude.chrome', codex: 'codex.chrome' }

/** Whether a provider is one whose sessions Orbit can start with Chrome. */
export const isChromeProvider = (provider: Provider): provider is ChromeProvider => CHROME_PROVIDERS.includes(provider as ChromeProvider)
