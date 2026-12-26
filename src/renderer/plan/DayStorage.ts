import type { DayAccount, DayMeeting } from '../../shared/planDay'

export interface DayStorage {
  accounts: DayAccount[]
  active: string | null
  revoked: { key: string; at: number; identities: DayAccount['identities'] }[]
  adHoc: DayMeeting[]
}

export interface DaySelection {
  day: string
  id: string
  meetingOnly?: boolean
}

export const dayStorageKey = 'orbit.plan.day.v1'
export const dayNotesKey = 'orbit.plan.notes.v1'
export const dayWorkingHoursKey = 'orbit.plan.hours.v1'
export const dayScrollKey = 'orbit.plan.scroll.v1'
export const daySelectionKey = 'orbit.plan.day.selection.v1'

export function readDayLocal<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}

export function writeDayLocal<T>(key: string, value: T): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

interface DayScroll {
  rail: number
  middle: number
  workspace: number
  schedule: number
}

const scrollOffset = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0

export function readDayScroll(): DayScroll | null {
  try {
    const saved: Partial<DayScroll> | null = JSON.parse(sessionStorage.getItem(dayScrollKey) ?? 'null')
    if (!saved) return null
    return {
      rail: scrollOffset(saved.rail),
      middle: scrollOffset(saved.middle),
      workspace: scrollOffset(saved.workspace),
      schedule: scrollOffset(saved.schedule),
    }
  } catch {
    return null
  }
}

export function writeDayScroll(scroll: DayScroll): void {
  try {
    sessionStorage.setItem(dayScrollKey, JSON.stringify(scroll))
  } catch {
    // The view is still usable if its scroll position cannot be saved.
  }
}
