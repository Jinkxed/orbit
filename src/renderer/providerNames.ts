import type { Provider } from '../shared/types'

/** How Settings names each provider. ChatGPT is how Chad names Codex. */
export const PROVIDER_NAME: Record<Provider, string> = { claude: 'Claude', codex: 'ChatGPT', gemini: 'Gemini' }
