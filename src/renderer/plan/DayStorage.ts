import { dayAccountKey, sameCalendarAccount, type DayAccount, type DayMeeting, type DaySnapshot } from '../../shared/planDay'

export interface DayStorage {
  accounts: DayAccount[]
  active: string | null
  revoked: { key: string; at: number; identities: DayAccount['identities'] }[]
  adHoc: DayMeeting[]
}

// Resolve both manual and scheduled reads to the stored key before checking exclusions or revocation.
export function alignDayAccount(snapshot: DaySnapshot, data: DayStorage): DaySnapshot {
  const key = dayAccountKey(snapshot.account)
  const saved = data.active && sameCalendarAccount(data.active, key) ? data.active
    : data.accounts.find(item => sameCalendarAccount(item.key, key))?.key
      ?? data.revoked.find(item => sameCalendarAccount(item.key, key))?.key
  if (!saved || saved === key) return snapshot
  return { ...snapshot, account: { ...snapshot.account, provider: JSON.parse(saved)[0] } }
}

export interface DaySelection {
  day: string
  id?: string
  meetingOnly?: boolean
}

export const dayStorageKey = 'orbit.plan.day.v1'
export const dayNotesKey = 'orbit.plan.notes.v1'
export const dayWorkingHoursKey = 'orbit.plan.hours.v1'
export const dayScrollKey = 'orbit.plan.scroll.v1'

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
