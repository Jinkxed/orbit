import { useCallback, useEffect, useRef, useState } from 'react'
import { visibleReads } from '../state/visibleReads'
import { latestRead } from '../state/useBridgeRead'
import { APPEARANCE_KEY } from '../../shared/themes'
import { errorMessage } from '../../shared/errors'
import type { ManagedBridge, ManagedState } from '../../shared/managedRuns'
import type { Revision } from '../../shared/portableAgents'
import type { OrbitBridge } from '../../shared/types'

export function useManagedState(api: ManagedBridge, draft: Revision, onChange: OrbitBridge['onChange'], runId?: string) {
  const { id, revision } = draft
  const key = id + ':' + revision + ':' + (runId ?? '')
  const [loaded, setLoaded] = useState<{ key: string; state: ManagedState }>()
  const [failure, setFailure] = useState<{ key: string; message: string }>()
  const readCurrent = useRef<() => Promise<void>>()
  const refresh = useCallback(async () => {
    await readCurrent.current?.()
  }, [])
  useEffect(() => {
    let hasSession = false
    const { reread, refresh, dispose } = latestRead(() => api.state({ id, revision }, runId), (next) => {
      hasSession = next.runId !== null
      setLoaded({ key, state: next })
      setFailure(undefined)
    }, (err) => setFailure({ key, message: errorMessage(err) }))
    const reads = visibleReads()
    const off = onChange((event) => {
      if (event.kind === 'managed' || event.kind === 'portable' || (event.kind === 'settings' && event.key !== APPEARANCE_KEY) || event.kind === 'models' ||
          (hasSession && ((event.kind === 'outside' && !event.pairedWithSessions) || (event.kind === 'sessions' && event.runIds?.length !== 0)))) reads.request(reread)
    })
    readCurrent.current = refresh
    reads.request(reread)
    return () => {
      reads.dispose()
      dispose()
      readCurrent.current = undefined
      off()
    }
  }, [api, id, revision, key, onChange, runId])
  return {
    state: loaded?.key === key ? loaded.state : null,
    readError: failure?.key === key ? failure.message : null,
    refresh,
  }
}
