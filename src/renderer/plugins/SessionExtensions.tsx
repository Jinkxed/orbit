import { Button, HStack } from '@orbit/design-system'
import { pluginKey, type InstalledPlugin } from '../../shared/plugins/install'
import type { OutsideRow } from '../../shared/types'

export function SessionExtensions({ plugins, row, onOpen }: {
  plugins: InstalledPlugin[]
  row: OutsideRow
  onOpen(plugin: InstalledPlugin, row: OutsideRow): void
}) {
  if (!plugins.length) return null
  return (
    <HStack gap="gap-xs" wrap>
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
