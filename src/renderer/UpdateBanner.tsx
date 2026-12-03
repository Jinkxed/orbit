import { Button, HoverTooltip, Text, VisuallyHidden } from '@orbit/design-system'
import { RotateCw } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useAction } from './state/useAction'
import { CompactRail } from './tabs/compactRail'

/**
 * "Restart to update" with the version, beside Settings in the top bar, once an update is downloaded; nothing before
 * then (checks and downloads stay quiet: main logs failures). Restarting quits and installs it. In the icon-only rail
 * (CompactRail), too narrow for the words, it is a restart icon that says them in its tooltip.
 */
export function UpdateBanner({ bridge }: { bridge: Pick<OrbitBridge, 'updates' | 'onChange'> }) {
  const iconOnly = useContext(CompactRail)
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
      {/* In the compact rail the error is read out and shown in the button's tooltip; its words would not fit. */}
      {install.error &&
        (iconOnly ? (
          <VisuallyHidden role="alert">{install.error}</VisuallyHidden>
        ) : (
          <Text variant="body-xs" tone="system-destructive" role="alert">
            {install.error}
          </Text>
        ))}
      {/* The button's title case would make "Restart To Update To 0.2.0"; the version is in the tooltip and name. */}
      <HoverTooltip
        content={iconOnly ? (install.error ?? `Restart to update to ${version}`) : `Orbit ${version} is ready`}
        focusable={false}
      >
        <Button
          hierarchy="ghost"
          size="sm"
          iconOnly={iconOnly}
          startIcon={iconOnly ? <RotateCw /> : undefined}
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
