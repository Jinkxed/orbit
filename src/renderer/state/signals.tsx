import { createContext, useContext, useEffect, useMemo, useRef } from 'react'
import board from '../board/Board.module.css'
import { Text } from '@orbit/design-system'
import type { ChangeEvent, OrbitBridge, OutsideRow } from '../../shared/types'
import type { Activities, Activity } from '../../shared/shell'
import { sessionKey } from '../../shared/thread'
import { rowTitle } from '../../shared/outside'
import { useBridgeRead } from './useBridgeRead'
import { useSettingsChoice } from './useSettingsChoice'
import type { Visit } from './history'

const UNREAD = 'ui.markedUnread'
const read = async (settings: OrbitBridge['settings']): Promise<string[]> => {
  const keys: unknown = JSON.parse(await settings.get(UNREAD) ?? '[]')
  return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : []
}
const changed = (e: ChangeEvent) => e.kind === 'shells' || e.kind === 'terminals' || (e.kind === 'outside' && !e.seenOnly)
const same = (a: Activities, b: Activities) => JSON.stringify(a) === JSON.stringify(b)

function bySession(records: Activities | null) {
  const result = new Map<string, Activity[]>()
  for (const [key, lines] of records ?? []) result.set(key, [...(result.get(key) ?? []), ...lines])
  return result
}
export const Signals = createContext<{ marks: string[]; activity: Map<string, Activity[]> }>({ marks: [], activity: new Map() })

// A run can gain its native key after it was marked. An outside session keeps its native key when filed.
function markKey(row: OutsideRow, marks: string[]) {
  return row.kind === 'run' && marks.includes('run:' + row.id) ? 'run:' + row.id : row.cardKey
}

export function useSignals(bridge: OrbitBridge, row: OutsideRow | undefined, visit: Visit) {
  const activity = useBridgeRead(bridge.onChange, bridge.sessions.activity, changed, { same })
  const marks = useSettingsChoice<string[]>(bridge.settings, [], read)
  const key = row && markKey(row, marks.value)
  // Clear saved unread reminders when their sessions are visited.
  const arrived = useRef<Visit>()
  useEffect(() => {
    if (!key || !marks.loaded) {
      arrived.current = undefined
      return
    }
    if (arrived.current === visit) return
    arrived.current = visit
    if (marks.value.includes(key)) {
      const next = marks.value.filter((k) => k !== key)
      marks.write(next, [[UNREAD, JSON.stringify(next)]])
    }
  }, [key, marks, visit])
  const value = useMemo(() => ({ marks: marks.value, activity: bySession(activity) }), [marks.value, activity])
  return { value, error: marks.error }
}

const labels = { blocked: 'Waiting', working: 'Running', error: 'Failed', done: 'Finished' }
export function StatusLines({ id }: { id: string }) {
  const { activity } = useContext(Signals)
  const entries = activity.get(id)
  if (!entries?.length) return null
  return <div style={{ maxHeight: 88, overflow: 'auto', overflowWrap: 'anywhere' }}>
    {entries.map(({ state, text }, i) => (
      <div key={i}><Text variant="body-xs" tone={state === 'error' ? 'system-destructive' : 'secondary'}>
        {labels[state]} · {text}
      </Text></div>
    ))}
  </div>
}

export function CardSignals({ rows, onView }: { rows: OutsideRow[]; onView(row: OutsideRow): void }) {
  const { marks, activity } = useContext(Signals)
  if (!activity.size && !marks.length) return null
  return <>{rows.map((row) => {
    const key = sessionKey({ type: row.kind, id: row.id })
    const marked = marks.includes(markKey(row, marks))
    const entries = activity.get(key) ?? []
    const first = entries.find((s) => s.state === 'blocked') ?? entries.find((s) => s.state === 'error') ?? entries[0]
    if (!marked && !first) return null
    const line = [marked && 'Unread', row.parentId && rowTitle(row), first && labels[first.state], first?.text, entries.length > 1 && '+' + (entries.length - 1)].filter(Boolean).join(' · ')
    return (
      <button key={key} type="button" className={board.open} onClick={() => onView(row)}>
        <Text variant="body-xs" as="span" className={board.signal} title={line}>{line}</Text>
      </button>
    )
  })}</>
}
