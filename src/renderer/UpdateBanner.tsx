import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { useEffect, useState } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useAction } from './state/useAction'

/**
 * "Restart to update" with the version, beside Settings in the top bar, once an update is downloaded; nothing before
 * then (checks and downloads stay quiet: main logs failures). Restarting quits and installs it.
 */
export function UpdateBanner({ bridge }: { bridge: Pick<OrbitBridge, 'updates' | 'onChange'> }) {
  const [version, setVersion] = useState<string | null>(null)
  const install = useAction()
  useEffect(() => {
    let live = true
    // Subscribed first, so a change while the first read is on its way is not lost to it; once one has come, the first
    // read is older than it (an update dropped after the read began would otherwise come back), so it is ignored.
    let changed = false
    const off = bridge.onChange((e) => {
      if (e.kind !== 'update') return
      changed = true
      setVersion(e.version)
    })
    void bridge.updates.ready().then((v) => live && !changed && setVersion(v))
    return () => {
      live = false
      off()
    }
  }, [bridge])
  if (version === null) return null
  return (
    <>
      {install.error && (
        <Text variant="body-xs" tone="system-destructive" role="alert">
          {install.error}
        </Text>
      )}
      {/* The button's title case would make "Restart To Update To 0.2.0"; the version is in the tooltip and name. */}
      <HoverTooltip content={`Orbit ${version} is ready`} focusable={false}>
        <Button
          hierarchy="ghost"
          size="sm"
          aria-label={`Restart to update to ${version}`}
          disabled={install.busy}
          onClick={() => void install.run(() => bridge.updates.install())}
        >
          Restart to update
        </Button>
      </HoverTooltip>
    </>
  )
}
