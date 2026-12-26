import { useCallback, useEffect, useRef, useState } from 'react'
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
    if (hidden) return
    let linked: string | null = null
    let watch: string | undefined
    let shown = false
    let queued = false
    let disposed = false
    const { reread, refresh, dispose } = latestRead(() => watch
      ? api.state({ id, revision }, runId, watch) : api.state({ id, revision }, runId), (next) => {
      linked = next.runId
      setLoaded({ key, state: next })
      setFailure(undefined)
    }, (err) => setFailure({ key, message: errorMessage(err) }))
    const request = () => {
      if (disposed || queued) return
      if (document.hidden) {
        visibility()
        return
      }
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!disposed && !document.hidden) void reread()
      })
    }
    const stop = () => {
      dispose()
      if (watch) void api.stopState?.(watch).catch(() => {})
      watch = undefined
      readCurrent.current = undefined
    }
    const visibility = () => {
      if (shown === !document.hidden) return
      shown = !document.hidden
      if (!shown) stop()
      else {
        watch = api.stopState ? crypto.randomUUID() : undefined
        readCurrent.current = async () => { if (!document.hidden) await refresh() }
        request()
      }
    }
    // Subscribe first, so changes during the initial read still invalidate it.
    const off = onChange((event) => {
      if (event.kind === 'portable') {
        const affected = event.configuredId ?? event.archivedId ?? event.savedId
        if (affected && affected !== id) return
      }
      if (event.kind === 'managed' && event.agentId && event.agentId !== id) return
      const direct = !api.stopState && event.kind === 'sessions' && (event.settledAgentIds?.includes(id) ||
        (!!runId && event.runIds?.includes(runId)) || (!!linked && event.runIds?.includes(linked)))
      const ambiguous = !api.stopState && (linked || runId) &&
        ((event.kind === 'outside' && !event.outsideIds && !event.pairedWithSessions) || (event.kind === 'sessions' && !event.runIds))
      if ((event.kind === 'managed-preference' && event.agentId === id) || event.kind === 'managed' || event.kind === 'portable' || (event.kind === 'settings' && modelKeys.has(event.key)) ||
          event.kind === 'models' || (event.kind === 'managed-editor' && event.watch === watch) || direct || ambiguous) request()
    })
    document.addEventListener('visibilitychange', visibility)
    visibility()
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', visibility)
      stop()
      off()
    }
  }, [api, id, revision, key, onChange, runId, hidden])
  return {
    state: loaded?.key === key ? loaded.state : null,
    readError: failure?.key === key ? failure.message : null,
    refresh,
  }
}
