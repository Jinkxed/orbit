import { msFromIso } from './dates'
import type { Provider } from './types'

/** Which limit a usage window measures: a short session, the week, a monthly credit budget, or anything else. */
export type UsageKind = 'session' | 'weekly' | 'monthly' | 'other'

/** One limit a provider reports: how much of it is used (0 to 100) and when it resets (ISO), when known. */
export interface UsageWindow {
  label: string
  kind: UsageKind
  percentUsed: number
  /** Include the remaining share beside the used percentage. */
  showRemaining?: boolean
  resetsAt: string | null
}

/** How close a window is to its limit, for tinting: warning from 75% used, critical from 90%. */
export type UsageSeverity = 'normal' | 'warning' | 'critical'

/** The severity of a window that is this percent used. */
export function severityOf(percentUsed: number): UsageSeverity {
  if (percentUsed >= 90) return 'critical'
  if (percentUsed >= 75) return 'warning'
  return 'normal'
}

/**
 * One provider's usage as its CLI last reported it. `unavailable` means the sign-in reports no limits; `error` means
 * the call failed. Either carries a one-sentence `reason`. The headline is the window the usage corner shows; `windows`
 * holds every window, for hover detail and the Providers tab. A call that fails after a good reading keeps that
 * reading (its windows and when it was checked) with the failure as `error`, until a call succeeds again.
 */
export interface ProviderUsage {
  provider: Provider
  state: 'ok' | 'unavailable' | 'error'
  reason?: string
  /** Why the last call failed, on a reading kept from an earlier good call. */
  error?: string
  headline: UsageWindow | null
  windows: UsageWindow[]
  checkedAt: string
}

/** The last usage of every provider Orbit checked; a hidden or missing provider has no entry. */
export type UsageSnapshot = Partial<Record<Provider, ProviderUsage>>

/**
 * When a provider's weekly window resets, in epoch ms: its first weekly window's (the headline, when that is weekly).
 * Null without usage, without a weekly window, or when that window has no reset time.
 */
export function weeklyResetsAt(usage: ProviderUsage | undefined): number | null {
  return msFromIso(usage?.windows.find((w) => w.kind === 'weekly')?.resetsAt)
}
