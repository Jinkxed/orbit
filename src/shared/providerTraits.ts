import type { Provider } from './types'

/** What each provider can do in Orbit, where they differ: read here, never by naming a provider. */
export interface ProviderTraits {
  /**
   * Keeps one conversation of its own (the ChatGPT dot): never a side session, and nothing forks
   * into it; a new session with it continues that conversation.
   */
  oneConversation: boolean
  /** Runs on this Mac in a folder (the agent CLIs); one reached over its own service has no folder. */
  local: boolean
  /** Its turns feed Tasks and Orbit's model jobs (titles, waiting); the dot's are ChatGPT's own. */
  analyzed: boolean
  /** Why a rename stays in Orbit, for a provider whose app takes none from Orbit; null when renames go on to its app. */
  renameStaysInOrbit: string | null
  /** Orbit can stop its turn. */
  stoppable: boolean
  /** Shell commands (`!cmd`) run beside it, their output going with the next message. */
  shell: boolean
  /** Takes slash commands and skills. */
  commands: boolean
  /** Orbit can read the provider's subagent conversations. */
  subagents: boolean
}

const CLI: ProviderTraits = {
  oneConversation: false,
  local: true,
  analyzed: true,
  renameStaysInOrbit: null,
  stoppable: true,
  shell: true,
  commands: true,
  subagents: false,
}

export const PROVIDER_TRAITS: Record<Provider, ProviderTraits> = {
  claude: { ...CLI, subagents: true },
  codex: { ...CLI, subagents: true },
  copilot: { ...CLI, analyzed: false, renameStaysInOrbit: 'Use /rename to rename the Copilot CLI session' },
  // The Antigravity CLI takes no rename over ACP.
  gemini: { ...CLI, renameStaysInOrbit: 'Gemini takes no renames from Orbit' },
  // ChatGPT has Pause for its turn; a shell command's output would post into its conversation; its name is ChatGPT's;
  // and every message of its would otherwise cost a model call in Tasks and housekeeping.
  dot: {
    oneConversation: true,
    local: false,
    analyzed: false,
    renameStaysInOrbit: "your dot's name is set in ChatGPT",
    stoppable: false,
    shell: false,
    commands: false,
    subagents: false,
  },
}
