import { useEffect, useState } from 'react'
import type { OrbitBridge, UpdateState } from '../../shared/types'
import { NO_UPDATE } from '../../shared/updates'

/**
 * The packaged app's update state, kept current by main's 'update' events. Subscribed before the first read, so a change
 * while that read is on its way is not lost to it; once a change has come, the first read is older than it (an update
 * dropped after the read began would otherwise come back), so it is ignored.
 */
export function useUpdateState(bridge: Pick<OrbitBridge, 'updates' | 'onChange'>): UpdateState {
  const [state, setState] = useState<UpdateState>(NO_UPDATE)
  useEffect(() => {
    let live = true
    let changed = false
    const off = bridge.onChange((e) => {
      if (e.kind !== 'update') return
      changed = true
      const { kind: _, ...next } = e
      setState(next)
    })
    void bridge.updates.state().then((s) => live && !changed && setState(s))
    return () => {
      live = false
      off()
    }
  }, [bridge])
  return state
}
