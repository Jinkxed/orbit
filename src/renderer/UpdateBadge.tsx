import { Button, HoverTooltip } from '@orbit/design-system'
import { CircleArrowUp } from 'lucide-react'
import { useState } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useUpdateState } from './state/useUpdateState'
import styles from './UpdateBadge.module.css'

/**
 * A green up arrow beside the navigation's plus once an update is downloaded; nothing before then (checks and downloads
 * stay quiet: main logs failures). Its tooltip names the version; clicking it runs `onInstall`, which quits and installs
 * the update and puts any failure on the shell's error line, so this row only ever holds icons and the plus stays put.
 */
export function UpdateBadge({ bridge, onInstall }: { bridge: Pick<OrbitBridge, 'updates' | 'onChange'>; onInstall(): Promise<void> }) {
  const version = useUpdateState(bridge).ready
  // Held from the click until the install answers, so a second click does not ask again.
  const [installing, setInstalling] = useState(false)
  if (version === null) return null
  return (
    <HoverTooltip content={`Orbit ${version} is ready. Restart to update`} focusable={false}>
      <Button
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<CircleArrowUp />}
        aria-label={`Restart to update to ${version}`}
        className={styles.badge}
        disabled={installing}
        onClick={() => {
          setInstalling(true)
          void onInstall().finally(() => setInstalling(false))
        }}
      />
    </HoverTooltip>
  )
}
