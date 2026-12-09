import { createContext, createElement, useCallback, useContext } from 'react'
import type { ReactNode } from 'react'
import { SCHEDULE_KEY, type WeekHours } from '../../shared/schedule'
import { AGENT_PREFERRED_KEY, HIDDEN_KEY } from '../../shared/agents'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from '../state/useBridgeRead'

/** How often the hours are read again with nothing else changing, so the week's time moves on. */
const REREAD_MS = 60_000

/** The settings the week's hours follow: the schedule, and the default agent (its weekly reset starts the week). */
const HOURS_KEYS = new Set([SCHEDULE_KEY, AGENT_PREFERRED_KEY, HIDDEN_KEY])

/** What changes the week's hours: a usage read (the week can start at a new reset) or one of HOURS_KEYS. */
const changesHours = (e: ChangeEvent): boolean => e.kind === 'usage' || (e.kind === 'settings' && HOURS_KEYS.has(e.key))

/** Whether two reads say the same, so a minute's read that changed nothing re-renders nothing. */
const sameHours = (a: WeekHours, b: WeekHours): boolean =>
  a.weekStart === b.weekStart && a.agentMs === b.agentMs && a.humanMs === b.humanMs && a.ratio === b.ratio && a.previousRatio === b.previousRatio

/** Undefined outside a WeekHoursProvider; null inside one until its first read answers. */
const WeekHoursContext = createContext<WeekHours | null | undefined>(undefined)

/**
 * Reads this week's agent and human hours once for every composer under it: at once, every minute while the window
 * shows, and on a usage, schedule, default agent or hidden providers change. Only the newest read lands; a read that fails keeps what showed.
 */
export function WeekHoursProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'hours' | 'onChange'>; children: ReactNode }) {
  const read = useCallback(() => bridge.hours.get(), [bridge])
  const hours = useBridgeRead(bridge.onChange, read, changesHours, { intervalMs: REREAD_MS, same: sameHours })
  return createElement(WeekHoursContext.Provider, { value: hours }, children)
}

/** This week's hours from the nearest WeekHoursProvider: null before its first read answers, undefined outside one. */
export function useWeekHours(): WeekHours | null | undefined {
  return useContext(WeekHoursContext)
}
