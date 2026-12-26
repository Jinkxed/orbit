import { useCallback, useRef, useState } from 'react'
import type { CalendarBridge, CalendarStatus } from '../../shared/calendarAgent'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from '../state/useBridgeRead'
import { useCovered } from '../state/covered'

const unavailable: CalendarStatus = { enabled: false, error: 'Calendar Agent is unavailable.' }

export function useCalendarAgent(api: CalendarBridge | undefined, onChange: OrbitBridge['onChange']) {
  const covered = useCovered()
  const id = useRef<string>()
  const discovering = useRef(true)
  const refreshRef = useRef<() => Promise<void>>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const read = useCallback(async () => {
    if (!api || document.hidden) throw new Error('Calendar Agent read paused.')
    const next = await api.status()
    if (document.hidden) throw new Error('Calendar Agent read paused.')
    return next
  }, [api])
  const changed = useCallback((event: ChangeEvent) => {
    const key = id.current
    if (event.kind === 'portable' && event.calendar) {
      // A fast first turn can settle before React renders the new binding.
      id.current = event.configuredId
      return true
    }
    if (!key) return discovering.current && event.kind === 'sessions' && !!event.settledAgentIds?.length
    if (event.kind === 'sessions') return !!event.settledAgentIds?.includes(key)
    if (event.kind === 'managed') return !event.handedOff && event.agentId === key
    return event.kind === 'portable' && [event.savedId, event.archivedId, event.configuredId].includes(key)
  }, [])
  const status = useBridgeRead(onChange, read, changed, { paused: covered || !api, retryFallback: unavailable, refreshRef })
  id.current = status?.id
  discovering.current = pending || !status || status === unavailable
  async function change(accountKey?: string) {
    if (!api || pending) return
    setError('')
    setPending(true)
    try {
      if (status?.enabled && status.id) await api.pause(status.id)
      else if (accountKey) await api.enable(accountKey)
      else await api.enable()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      await refreshRef.current?.()
      setPending(false)
    }
  }
  return { status, pending, error, change }
}

export type CalendarControl = ReturnType<typeof useCalendarAgent>
