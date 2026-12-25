import { useCallback, useEffect, useRef, useState } from 'react'
import { visibleReads } from '../state/visibleReads'
import { latestRead } from '../state/useBridgeRead'
import { AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY } from '../../shared/agents'
import { MODELS_SHOWN_KEY } from '../../shared/models'
import { errorMessage } from '../../shared/errors'
import type { ManagedBridge, ManagedState } from '../../shared/managedRuns'
import type { Revision } from '../../shared/portableAgents'
import type { OrbitBridge } from '../../shared/types'

// Managed state derives its available models from these settings. Ticket and notification
// choices do not change the binding, project validation or attempt history.
const modelKeys = new Set([AGENT_DEFAULT_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY, MODELS_SHOWN_KEY])

export function useManagedState(api: ManagedBridge, draft: Revision, onChange: OrbitBridge['onChange'], runId?: string, hidden = false) {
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
    const reads = hidden ? undefined : visibleReads()
    const off = reads && onChange((event) => {
      if (event.kind === 'portable' && event.configuredId && event.configuredId !== id) return
      if (event.kind === 'managed' || event.kind === 'portable' || (event.kind === 'settings' && modelKeys.has(event.key)) || event.kind === 'models' ||
          (hasSession && ((event.kind === 'outside' && !event.pairedWithSessions) || (event.kind === 'sessions' && event.runIds?.length !== 0)))) reads.request(reread)
    })
    readCurrent.current = refresh
    reads?.request(reread)
    return () => {
      reads?.dispose()
      dispose()
      readCurrent.current = undefined
      off?.()
    }
  }, [api, id, revision, key, onChange, runId, hidden])
  return {
    state: loaded?.key === key ? loaded.state : null,
    readError: failure?.key === key ? failure.message : null,
    refresh,
  }
}
