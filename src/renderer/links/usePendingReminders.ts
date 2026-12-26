import { useEffect, useState } from 'react'
import type { OrbitBridge } from '../../shared/types'
import type { PendingReminder } from '../foryou/ReminderRow'

export function usePendingReminders(bridge: OrbitBridge, active: boolean) {
  const [rows, setRows] = useState<PendingReminder[] | null>(null)
  useEffect(() => {
    const api = bridge.links
    if (!api || !active) {
      // A landing on return waits for this visit's list.
      setRows(null)
      return
    }
    let current = true
    let loading = false
    let initial = true
    const dirty = new Set<string>()
    async function read() {
      if (!api || !current || loading || document.hidden || (!initial && !dirty.size)) return
      const ids = initial ? undefined : [...dirty]
      dirty.clear()
      loading = true
      try {
        const next = await api.reminders(ids)
        if (current) {
          initial = false
          if (!ids) setRows(next)
          else {
            const changed = new Set(ids)
            setRows(old => [...(old ?? []).filter(row => !changed.has(row.id)), ...next].sort((a, b) => a.dueAt - b.dueAt))
          }
        }
      } catch {
        if (current) { initial = true; setRows([]) }
      } finally {
        loading = false
        if (dirty.size) void read()
      }
    }
    const off = bridge.onChange(e => {
      if (e.kind !== 'reminders') return
      for (const id of e.ids) dirty.add(id)
      void read()
    })
    document.addEventListener('visibilitychange', read)
    void read()
    return () => {
      current = false
      document.removeEventListener('visibilitychange', read)
      off()
    }
  }, [active, bridge])
  return active ? rows : null
}
