import { effortLabel, PROVIDER_EFFORTS, SEED_CATALOG, versionAtLeast, type ModelInfo } from './models'
import { OPENROUTER_MODELS } from './openrouter'
import { PROVIDER_TRAITS } from './providerTraits'
import { CLI_PROVIDERS, isAutomationProvider, type CliProvider } from './types'

/** A feature and how it works with each agent CLI: Yes, or a short qualifier where it differs. The dot is in EXPERIMENTAL. */
export interface ProviderFeature {
  name: string
  support: Record<CliProvider, string>
}

function byProvider(support: (provider: CliProvider) => string): Record<CliProvider, string> {
  return Object.fromEntries(CLI_PROVIDERS.map((provider) => [provider, support(provider)])) as Record<CliProvider, string>
}

const yesNo = (supported: boolean): string => supported ? 'Yes' : 'No'
const both = { claude: 'Yes', codex: 'Yes' }
const all = byProvider(() => 'Yes')
/** Claude reads files inline, except in a reply into a session another app holds: its inbox takes text only. */
const pathOnly = "Yes; only a path into another app's session"

/**
 * Fast mode among current models on a provider's own route. When the installed Claude Code is older than the
 * model's minimum version or unknown, include the minimum version even if the CLI did not report Fast mode.
 */
function fastModels(catalog: readonly ModelInfo[], claudeVersion: string | null): string {
  const models = catalog.filter((m) => !m.route && !m.retired && m.current !== false)
  const fast = models.filter((m) => m.fast || (m.fastSince && (claudeVersion === null || !versionAtLeast(claudeVersion, m.fastSince))))
  if (fast.length === 0) return 'No'
  if (fast.length === models.length && fast.every((m) => !m.fastSince)) return 'Yes'
  return fast.map((m) => (m.fastSince ? `${m.label} (Claude Code ${m.fastSince}+)` : m.label)).join(', ')
}

/** The provider's efforts as a range, lowest to highest: "Low to Max". */
function effortRange(provider: CliProvider): string {
  if (provider === 'copilot') return 'CLI default'
  const efforts = PROVIDER_EFFORTS[provider]
  return `${effortLabel(efforts[0]!)} to ${effortLabel(efforts.at(-1)!)}`
}

/** Support by CLI, including the current model capabilities from the catalog the caller supplies. */
export function providerFeatures(
  modelsFor: (provider: CliProvider) => readonly ModelInfo[],
  claudeVersion: string | null = null,
): ProviderFeature[] {
  const local = byProvider((p) => yesNo(PROVIDER_TRAITS[p].local))
  const automated = byProvider(p => yesNo(isAutomationProvider(p)))
  return [
    { name: 'Start and resume sessions', support: all },
    { name: 'Install the agent from Orbit', support: { claude: 'Yes', codex: 'Yes; installs the ChatGPT app', copilot: 'Yes, with Homebrew', gemini: 'Yes' } },
    { name: 'Choose the model', support: { ...both, copilot: 'Default or models reported by a session', gemini: 'What the account offers (Hydrogen on the starter quota)' } },
    {
      name: "OpenRouter's Auto and Auto Code models",
      support: byProvider((p) => OPENROUTER_MODELS.some((m) => m.provider === p) ? 'Yes; with an OpenRouter key, still on a ChatGPT sign-in' : 'No'),
    },
    { name: 'Effort', support: byProvider(effortRange) },
    { name: 'Fast mode (in the model menu)', support: byProvider((p) => fastModels(modelsFor(p), claudeVersion)) },
    { name: 'Image attachments', support: { claude: pathOnly, codex: 'Yes', copilot: 'When the model accepts images', gemini: 'Yes' } },
    { name: 'PDF attachments', support: { claude: pathOnly, codex: 'Yes; read from its saved path', copilot: 'By saved path', gemini: 'Yes; read from its saved path' } },
    { name: 'Other file attachments (any type)', support: { claude: 'Yes; read from its saved path', codex: 'Yes; read from its saved path', copilot: 'By saved path', gemini: 'Yes; read from its saved path' } },
    { name: 'Answer approvals and questions', support: { ...both, copilot: 'Approvals and supported forms', gemini: 'Approvals, Allow or Deny only' } },
    { name: 'Approvals for sessions started outside Orbit', support: { claude: 'Yes', codex: 'After a one-time trust step', copilot: 'No', gemini: 'No' } },
    {
      name: 'Remote control in the provider’s phone app (off by default)',
      support: { claude: 'Yes, in the Claude app', codex: "Yes, in the ChatGPT app, when the ChatGPT app's Control this Mac is off", copilot: 'No', gemini: 'No' },
    },
    { name: 'Sessions from other apps on the board', support: { ...both, copilot: 'No', gemini: 'No' } },
    { name: 'Reply into a session another app holds', support: { ...both, copilot: 'No', gemini: 'No' } },
    { name: 'Open in Claude, Open in Codex', support: { claude: 'Yes; the Claude app adds one Orbit started', codex: 'Yes, except sessions on OpenRouter', copilot: 'No', gemini: 'No' } },
    { name: 'Automatic model delegation', support: automated },
    { name: 'Child sessions (fresh or fork)', support: byProvider((p) => p === 'copilot' ? 'Fresh only' : yesNo(!PROVIDER_TRAITS[p].oneConversation)) },
    { name: 'Agent handoffs (send to, wait on and read sessions)', support: { ...both, copilot: 'When session tools are enabled', gemini: 'Yes; a long wait answers that it is still working, and the agent waits again' } },
    { name: 'Review preference changes from a session', support: byProvider(() => 'Mac composer with session tools') },
    { name: 'Read-only Orbit capability discovery', support: byProvider(() => 'Yes, when session tools are connected') },
    { name: 'Computer use', support: { ...both, copilot: 'No', gemini: 'No' } },
    { name: 'MCP servers and plugins from your own setup', support: { ...both, copilot: 'Through Copilot CLI', gemini: 'No' } },
    { name: 'Live MCP progress in a Mac session', support: { claude: 'Elapsed tool time when reported', codex: 'Task status when reported', copilot: 'Tool progress when reported', gemini: 'No' } },
    { name: '! shell commands', support: byProvider((p) => yesNo(PROVIDER_TRAITS[p].shell)) },
    {
      name: "Terminal in a session: the agent's own CLI, or your shell",
      support: { claude: 'Yes; Orbit steps aside while it runs', codex: 'Yes; shared live with Orbit', copilot: 'Orbit steps aside while it runs', gemini: 'Yes; Orbit steps aside while it runs' },
    },
    { name: 'Slash commands and skills from every provider', support: byProvider((p) => p === 'copilot' ? 'Supported commands reported by Copilot' : yesNo(PROVIDER_TRAITS[p].commands)) },
    {
      name: 'Skills anywhere in a message, not just first',
      support: byProvider((p) => {
        if (!PROVIDER_TRAITS[p].commands) return 'No'
        return p === 'copilot' ? 'First word only' : p === 'gemini' ? 'Not yet tried' : 'Yes'
      }),
    },
    { name: '@ file mentions in the composer', support: local },
    { name: 'Multiple folders in a session', support: { ...local, copilot: 'No' } },
    {
      name: 'Rename synced with the provider',
      support: byProvider((p) => {
        if (PROVIDER_TRAITS[p].renameStaysInOrbit) return 'Orbit only'
        return p === 'claude' ? 'Claude desktop, while running' : 'Yes'
      }),
    },
    {
      name: 'Housekeeping (titles, waiting checks)',
      support: byProvider((p) => {
        if (!PROVIDER_TRAITS[p].analyzed) return 'No'
        return p === 'claude' ? 'Yes' : 'Yes; Linear ticket checks run on Claude'
      }),
    },
    { name: 'Search recorded prompts and replies with ⌘K', support: all },
    { name: 'Tasks', support: automated },
    { name: 'Shifts: work run while you are away, on a schedule or by hand', support: automated },
    { name: 'Recovery after a restart', support: all },
    { name: 'Worktree cleanup when marked done', support: all },
    { name: 'Voice', support: { claude: 'Turn by turn', codex: 'Live in Orbit sessions, else turn by turn', copilot: 'Turn by turn', gemini: 'Turn by turn, not yet tried' } },
  ]
}

/** Public comparison from the bundled catalog, independent of any account or installed CLI. */
export function bundledProviderFeatures(): ProviderFeature[] {
  return providerFeatures((provider) => SEED_CATALOG.filter((model) => model.provider === provider))
}

/** What Orbit does on trial, outside the per-agent table: it may change or stop working. */
export const EXPERIMENTAL: string[] = [
  "ChatGPT dot: your dot as one ongoing session, with its confirmations, the tasks it starts, and batched updates on your sessions and new agent work for its notes.",
]

/** What Orbit does not do, so nobody has to ask. */
export const NOT_SUPPORTED: string[] = [
  'Claude Cowork and chat sessions (Claude Code only supported)',
  'ChatGPT Chat/Work sessions (ChatGPT Codex only supported)',
  'Windows and Linux: Orbit is macOS only',
  'Starting or applying ChatGPT or Claude cloud tasks, and sync across machines',
  'Creating worktrees or branches for the sessions you start (only shifts make their own)',
  'Subagent threads as their own cards',
  'Answering questions or plans from Claude sessions started outside Orbit (answer them in that app)',
  'Gemini and Copilot sessions started outside Orbit',
]
