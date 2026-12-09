import { Table, Text } from '@orbit/design-system'
import { memo } from 'react'
import { effortLabel, fastUnavailable, PROVIDER_EFFORTS, providerCatalog } from '../shared/models'
import { PROVIDER_NAME } from '../shared/providerNames'
import { CLI_PROVIDERS, type CliProvider } from '../shared/types'
import { useClaudeVersion } from './composer/claudeVersion'
import styles from './Settings.module.css'
import { useModels } from './state/useModels'

/** A feature and how it works with each agent CLI: Yes, or a short qualifier where it differs. The dot is in EXPERIMENTAL. */
interface Feature {
  name: string
  support: Record<CliProvider, string>
}

const both = { claude: 'Yes', codex: 'Yes' }
const all = { ...both, gemini: 'Yes' }
/** Claude reads files inline, except in a reply into a session another app holds: its inbox takes text only. */
const pathOnly = "Yes; only a path into another app's session"

/**
 * Which of the provider's current models (what Orbit supports now, whatever Chad's checklist shows) offer fast mode:
 * No when none do, Yes when all do with any CLI, else their names, each with the Claude Code it needs when it needs a
 * newer one. A model whose fast mode needs a newer Claude Code counts while this Mac's is older, or not known
 * (`claudeVersion` null, as on the website), however that one lists it; at or past that version, as the CLI lists it.
 */
function fastModels(provider: CliProvider, claudeVersion: string | null): string {
  const models = providerCatalog(provider).filter((m) => m.current !== false)
  const fast = models.filter((m) => m.fast || (m.fastSince && (claudeVersion === null || fastUnavailable(m.id, claudeVersion) !== null)))
  if (fast.length === 0) return 'No'
  if (fast.length === models.length && fast.every((m) => !m.fastSince)) return 'Yes'
  return fast.map((m) => (m.fastSince ? `${m.label} (Claude Code ${m.fastSince}+)` : m.label)).join(', ')
}

/** The provider's efforts as a range, lowest to highest: "Low to Max". */
function effortRange(provider: CliProvider): string {
  const efforts = PROVIDER_EFFORTS[provider]
  return `${effortLabel(efforts[0]!)} to ${effortLabel(efforts.at(-1)!)}`
}

/**
 * What Orbit does today, per provider, its fast mode row read from each provider's current models in the live catalog
 * and this Mac's Claude Code (`claudeVersion`, null when not known). A reference kept by hand otherwise: update it in
 * the same change that adds or drops a capability.
 */
export const supportedFeatures = (claudeVersion: string | null = null): Feature[] => [
  { name: 'Start and resume sessions', support: all },
  { name: 'Install the agent from Orbit', support: { claude: 'Yes', codex: 'Yes; installs the ChatGPT app', gemini: 'Yes' } },
  { name: 'Choose the model', support: { ...both, gemini: 'What the account offers (Hydrogen on the starter quota)' } },
  { name: 'Effort', support: { claude: effortRange('claude'), codex: effortRange('codex'), gemini: effortRange('gemini') } },
  { name: 'Fast mode (in the model menu)', support: { claude: fastModels('claude', claudeVersion), codex: fastModels('codex', claudeVersion), gemini: fastModels('gemini', claudeVersion) } },
  { name: 'Image attachments', support: { claude: pathOnly, codex: 'Yes', gemini: 'Yes' } },
  { name: 'PDF attachments', support: { claude: pathOnly, codex: 'Yes; read from its saved path', gemini: 'Yes; read from its saved path' } },
  { name: 'Other file attachments (any type)', support: { claude: 'Yes; read from its saved path', codex: 'Yes; read from its saved path', gemini: 'Yes; read from its saved path' } },
  { name: 'Answer approvals and questions', support: { ...both, gemini: 'Approvals, Allow or Deny only' } },
  { name: 'Approvals for sessions started outside Orbit', support: { claude: 'Yes', codex: 'After a one-time trust step', gemini: 'No' } },
  {
    name: 'Reach sessions from your phone (off until you turn it on)',
    support: { claude: 'Yes, in the Claude app', codex: "Yes, in the ChatGPT app, when the ChatGPT app's Control this Mac is off", gemini: 'No' },
  },
  { name: 'Sessions from other apps on the board', support: { ...both, gemini: 'No' } },
  { name: 'Claude Cowork sessions on the board, its scheduled tasks in Agents', support: { claude: 'Yes', codex: 'No', gemini: 'No' } },
  { name: 'Continue a Cowork session in Orbit', support: { claude: 'Yes; as a Claude Code session', codex: 'No', gemini: 'No' } },
  { name: 'Bring Cowork plugins and scheduled tasks to Claude Code', support: { claude: 'Yes', codex: 'No', gemini: 'No' } },
  { name: 'Reply into a session another app holds', support: { ...both, gemini: 'No' } },
  { name: 'Open in Claude, Open in Codex', support: { claude: 'Yes; the Claude app adds one Orbit started', codex: 'Yes', gemini: 'No' } },
  { name: 'Child sessions (fresh or fork)', support: all },
  { name: 'Agent handoffs (send to, wait on and read sessions)', support: { ...both, gemini: 'Yes; a long wait answers that it is still working, and the agent waits again' } },
  { name: 'Computer use', support: { ...both, gemini: 'No' } },
  { name: 'MCP servers and plugins from your own setup', support: { ...both, gemini: 'No' } },
  { name: '! shell commands', support: all },
  {
    name: "Terminal in a session: the agent's own CLI, or your shell",
    support: { claude: 'Yes; Orbit steps aside while it runs', codex: 'Yes; shared live with Orbit', gemini: 'Yes; Orbit steps aside while it runs' },
  },
  { name: 'Slash commands and skills from every provider', support: all },
  { name: 'Skills anywhere in a message, not just first', support: { ...both, gemini: 'Not yet tried' } },
  { name: '@ file mentions in the composer', support: all },
  { name: 'Rename synced with the provider', support: { claude: 'Claude desktop, while running', codex: 'Yes', gemini: 'Orbit only' } },
  { name: 'Housekeeping (titles, waiting checks)', support: { claude: 'Yes', codex: 'Yes; Linear ticket checks run on Claude', gemini: 'Yes; Linear ticket checks run on Claude' } },
  { name: 'Tasks', support: all },
  { name: 'Recovery after a restart', support: all },
  { name: 'Worktree cleanup when marked done', support: all },
  { name: 'Voice', support: { claude: 'Turn by turn', codex: 'Live in Orbit sessions, else turn by turn', gemini: 'Turn by turn, not yet tried' } },
]

/** What Orbit does on trial, outside the per-agent table: it may change or stop working. */
export const EXPERIMENTAL: string[] = [
  "ChatGPT dot: your dot as one ongoing session, with its confirmations, the tasks it starts, and batched updates on your sessions and new agent work for its notes. Uses ChatGPT's unpublished interface, so it may stop working.",
]

/** What Orbit does not do, so nobody has to ask. */
export const NOT_SUPPORTED: string[] = [
  'Other providers or surfaces: ChatGPT or Claude chat',
  'Windows and Linux: Orbit is macOS only',
  'Starting or applying ChatGPT or Claude cloud tasks, and sync across machines',
  'Creating worktrees or branches (Orbit only cleans them up)',
  'Subagent threads as their own cards',
  'Answering questions or plans from Claude sessions started outside Orbit (answer them in that app)',
  'Search inside transcripts: search covers session titles, first messages and folders',
  'Notifications while Orbit is open (with Orbit closed, a Claude or Codex turn Orbit started posts one when it needs your approval)',
  'Gemini sessions started outside Orbit',
]

/**
 * The Supported features section of Settings: a per-provider table of what works, on the models discovered now, what
 * is experimental, then what Orbit does not do. Memoized: it takes no props, and Settings keeps every section mounted
 * through each App update; a catalog change (useModels) still renders it again.
 */
export const SupportedFeatures = memo(function SupportedFeatures() {
  useModels()
  const features = supportedFeatures(useClaudeVersion().version)
  return (
    <>
      <Table aria-label="Supported features" paddingY="padding-sm" headerPaddingY="padding-xs" className={styles.features}>
        <Table.Head>
          <Table.Row>
            {['Feature', ...CLI_PROVIDERS.map((p) => PROVIDER_NAME[p])].map((label) => (
              <Table.HeaderCell key={label}>
                <Text variant="body-sm" tone="secondary">
                  {label}
                </Text>
              </Table.HeaderCell>
            ))}
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {features.map((f) => (
            <Table.Row key={f.name}>
              <Table.HeaderCell scope="row">
                <Text variant="body-sm">{f.name}</Text>
              </Table.HeaderCell>
              {CLI_PROVIDERS.map((p) => (
                <Table.Cell key={p}>
                  <Text variant="body-sm">{f.support[p]}</Text>
                </Table.Cell>
              ))}
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      <List title="Experimental" items={EXPERIMENTAL} />
      <List title="Not supported" items={NOT_SUPPORTED} />
    </>
  )
})

/** A titled list under the table. */
function List({ title, items }: { title: string; items: string[] }) {
  return (
    <>
      <Text variant="body-emphasis-sm" as="h3">
        {title}
      </Text>
      <ul aria-label={title} className={styles.unsupported}>
        {items.map((item) => (
          <li key={item}>
            <Text variant="body-sm">{item}</Text>
          </li>
        ))}
      </ul>
    </>
  )
}
