import { Table, Text } from '@orbit/design-system'
import { memo } from 'react'
import { providerCatalog } from '../../shared/models'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { EXPERIMENTAL, NOT_SUPPORTED, providerFeatures } from '../../shared/providerFeatures'
import { CLI_PROVIDERS } from '../../shared/types'
import { useClaudeVersion } from '../composer/claudeVersion'
import styles from './Settings.module.css'
import { useModels } from '../state/useModels'

export { EXPERIMENTAL, NOT_SUPPORTED }

/** Settings uses the catalog discovered on this Mac and its installed Claude Code version. */
export const supportedFeatures = (claudeVersion: string | null = null) => providerFeatures(providerCatalog, claudeVersion)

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
