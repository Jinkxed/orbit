import { Button, DropdownSelect, Table, Text } from '@orbit/design-system'
import { memo, useId, useMemo, useState } from 'react'
import { findCapabilities, resolveCapability, type Capability, type CapabilityScope } from '../shared/capabilities'
import { providerCatalog } from '../shared/models'
import { PROVIDER_NAME } from '../shared/providerNames'
import { EXPERIMENTAL, NOT_SUPPORTED, providerFeatures } from '../shared/providerFeatures'
import { CLI_PROVIDERS, isCliProvider, type CliProvider } from '../shared/types'
import { useClaudeVersion } from './composer/claudeVersion'
import { FeatureQuery } from './FeatureFinder'
import finder from './FeatureFinder.module.css'
import styles from './Settings.module.css'
import { useAgents } from './state/useAgents'
import { useModels } from './state/useModels'

export { EXPERIMENTAL, NOT_SUPPORTED }

/** Settings uses the catalog discovered on this Mac and its installed Claude Code version. */
export const supportedFeatures = (claudeVersion: string | null = null) => providerFeatures(providerCatalog, claudeVersion)

const providerOptions = CLI_PROVIDERS.map((value) => ({ value, label: PROVIDER_NAME[value] }))
const setupLabels = {
  appearance: 'Appearance settings',
  delegation: 'Delegation settings',
  export: 'Export settings',
  general: 'General settings',
  plugins: 'Plugin settings',
  providers: 'Provider setup',
  shifts: 'Shifts & schedule',
  tracker: 'Tracker permissions',
}

type FeatureSetup = keyof typeof setupLabels
const accessLabels = { available: 'Available', setup: 'Setup required', denied: 'Access denied', unverified: 'Unverified' }

function featureSetup(entry: Capability): FeatureSetup | undefined {
  if (entry.destination in setupLabels) return entry.destination as FeatureSetup
}

export const FeatureFinder = memo(function FeatureFinder({ onSetup }: { onSetup(section: FeatureSetup): void }) {
  const { preferred, raw, hidden } = useAgents()
  const [selected, setSelected] = useState<CliProvider>()
  const provider = selected ?? preferred
  const providerSetup = hidden.includes(provider) ? 'Turn on Show for this provider in Settings.'
    : raw?.[provider] === 'missing' ? 'Set up this provider on this Mac.' : undefined
  return <FeatureSearch provider={provider} providerSetup={providerSetup} onProvider={setSelected} onSetup={onSetup} />
})

const FeatureSearch = memo(function FeatureSearch({ provider, providerSetup, onProvider, onSetup }: {
  provider: CliProvider
  providerSetup?: string
  onProvider(provider: CliProvider): void
  onSetup(section: FeatureSetup): void
}) {
  const [query, setQuery] = useState('')
  const input = useId()
  const topic = query.trim()
  const entries = useMemo(() => findCapabilities(topic), [topic])
  const scope: CapabilityScope = { provider, evidence: () => providerSetup ? { access: 'setup', guidance: providerSetup } : undefined }

  return (
    <section className={finder.finder} aria-labelledby={`${input}-label`}>
      <FeatureQuery id={input} label="Find a feature" placeholder="Try reminders, delegation or Chrome"
        query={query} setQuery={setQuery}>
        <DropdownSelect
          name="Feature provider"
          size="xs"
          hierarchy="secondary"
          value={provider}
          options={providerOptions}
          onValueChange={(value) => { if (isCliProvider(value)) onProvider(value) }}
        />
      </FeatureQuery>
      {topic && <>
        <Text as="p" variant="body-sm" tone="secondary" role="status">
          {entries.length ? `${entries.length} ${entries.length === 1 ? 'feature' : 'features'} found` : 'No matching features.'}
        </Text>
        {!!entries.length && <ul className={finder.results} aria-label="Matching features">
          {entries.map((entry) => {
            const needsProvider = entry.owner === 'Orbit tool' || entry.owner === 'Provider' || entry.owner === 'Local skill'
            const result = resolveCapability(entry, needsProvider ? scope : { provider })
            const setup = result.supported ? (result.access === 'setup' ? 'providers' : featureSetup(entry)) : undefined
            return (
              <li key={entry.id} className={finder.result}>
                <div className={finder.resultCopy}>
                  <div className={finder.resultTitle}>
                    <Text as="h3" variant="body-emphasis-sm">{entry.title}</Text>
                    <Text variant="body-sm" tone="secondary">
                      {result.supported ? accessLabels[result.access] : 'Unsupported provider'}
                    </Text>
                  </div>
                  <Text as="p" variant="body-sm">{entry.purpose}</Text>
                  <Text as="p" variant="body-sm" tone="secondary">{result.guidance}</Text>
                </div>
                {setup && <Button size="xs" hierarchy="secondary" onClick={() => onSetup(setup)}>{setupLabels[setup]}</Button>}
              </li>
            )
          })}
        </ul>}
      </>}
    </section>
  )
})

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
