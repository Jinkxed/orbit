import type { Provider } from './types'

/** How Settings names each provider. ChatGPT is how Chad names Codex; "dot" is OpenAI's own word for a ChatGPT dot. */
export const PROVIDER_NAME: Record<Provider, string> = { claude: 'Claude', codex: 'ChatGPT', gemini: 'Gemini', copilot: 'Copilot', dot: 'dot' }
