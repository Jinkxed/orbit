import { Button, HStack } from '@orbit/design-system'
import { pluginKey, type InstalledPlugin } from '../../shared/plugins/install'
import { matchesPluginAccess, type References } from './homeReferences'
import type { HomeReference } from '../../shared/plugins/projects'
import type { OutsideRow } from '../../shared/types'

export function SessionExtensions({ plugins, row, onOpen, references, openReference }: {
  references?: References[]
  openReference?(reference: HomeReference): void
  plugins: InstalledPlugin[]
  row: OutsideRow
  onOpen(plugin: InstalledPlugin, row: OutsideRow): void
}) {
  if (!plugins.length) return null
  return (
    <HStack gap="gap-xs" wrap>
      {references?.flatMap(publication => {
        if (!plugins.some(plugin => matchesPluginAccess(plugin, publication))) return []
        return publication.labels.filter(item => item.cardKey === row.cardKey &&
          !row.tickets?.some(ticket => ticket.id === item.reference?.key)).map(({ text, reference }, i) => (
          reference ? <Button key={reference.token} hierarchy="ghost" size="xs" title={reference.url}
            onClick={() => openReference?.({ source: publication.source, approvalRevision: publication.approvalRevision,
              cardKey: row.cardKey, token: reference.token })}>
            {text}{reference.status && ' · ' + reference.status}
          </Button> : <span key={publication.source + i}>{text}</span>
        ))
      })}
      {plugins.map((plugin) => (
        <Button
          key={pluginKey(plugin.source)}
          size="xs"
          hierarchy="ghost"
          onClick={() => onOpen(plugin, row)}
          title={plugin.manifest.name}
        >
          {plugin.manifest.contributes['home.sessionActions'][0].label}
        </Button>
      ))}
    </HStack>
  )
}
