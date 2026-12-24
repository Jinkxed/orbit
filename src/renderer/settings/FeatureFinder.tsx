import { Button, DropdownSelect, Text } from '@orbit/design-system'
import { memo, useId, useMemo, useState } from 'react'
import { findCapabilities, resolveCapability, type CapabilityScope } from '../../shared/capabilities'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { CLI_PROVIDERS, isCliProvider, type CliProvider } from '../../shared/types'
import { featureTarget, setupLabels } from '../search/featureTargets'
import { useAgents } from '../state/useAgents'
import { FeatureQuery } from './FeatureQuery'
import finder from './FeatureFinder.module.css'

const providerOptions = CLI_PROVIDERS.map((value) => ({ value, label: PROVIDER_NAME[value] }))
type FeatureSetup = keyof typeof setupLabels
const accessLabels = { available: 'Available', setup: 'Setup required', denied: 'Access denied', unverified: 'Unverified' }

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
            const setup = result.supported ? (result.access === 'setup' ? 'providers' : featureTarget(entry.destination).setup) : undefined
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
