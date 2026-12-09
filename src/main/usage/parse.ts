import { isoFromSeconds } from '../../shared/dates'
import { isRecord, trimmedText } from '../../shared/guards'
import type { ProviderUsage, UsageKind, UsageWindow } from '../../shared/usage'
import { parseJsonObject } from '../jsonl'
import type { RateLimitSnapshot } from '../providers/codex/protocol/v2/RateLimitSnapshot'
import type { RateLimitWindow } from '../providers/codex/protocol/v2/RateLimitWindow'

/** What a parser reads from a CLI's report: everything in ProviderUsage but who it is for and when it was checked. */
export type ParsedUsage = Omit<ProviderUsage, 'provider' | 'checkedAt'>

/** Usage with no windows: a call that failed (`error`, the default) or a sign-in that reports no limits (`unavailable`). */
export const failed = (reason: string, state: 'unavailable' | 'error' = 'error'): ParsedUsage => ({ state, reason, headline: null, windows: [] })

/**
 * Usage read from these windows; with none, the provider is unavailable for this reason: its sign-in reports no limits
 * (pay as you go), which the usage corner shows as ∞. A report that listed limits Orbit could not read is an error
 * instead, never unavailable, so a capped sign-in is never shown as unlimited.
 */
const fromWindows = (windows: UsageWindow[], noneReason: string, headline = pickHeadline(windows)): ParsedUsage =>
  windows.length > 0 ? { state: 'ok', headline, windows } : failed(noneReason, 'unavailable')

const PREFERENCE: readonly UsageKind[] = ['weekly', 'monthly', 'other', 'session']

/**
 * The window the usage corner shows: the first weekly window (a provider lists its overall week before any narrower
 * one, so Claude's all-models week wins over a model's own), else monthly credits, else any other window, and the
 * short session window only when nothing else is reported. Null with no windows.
 */
export function pickHeadline(windows: UsageWindow[]): UsageWindow | null {
  for (const kind of PREFERENCE) {
    const found = windows.find((w) => w.kind === kind)
    if (found) return found
  }
  return null
}

// Claude: the assistant line of `claude -p /usage --output-format stream-json` carries `usage_report.rate_limits`.

interface ClaudeLimitRow {
  kind?: unknown
  percent?: unknown
  resets_at?: unknown
  scope?: { model?: { display_name?: unknown } | null; surface?: { display_name?: unknown } | null } | null
}

interface ClaudeRateLimits {
  limits?: ClaudeLimitRow[] | null
  extra_usage?: { is_enabled?: unknown; utilization?: unknown } | null
}

/** The display name a scoped Claude row is for (a model, else a surface), when it has one. */
const scopeName = (row: ClaudeLimitRow): string | null => trimmedText(row.scope?.model?.display_name) ?? trimmedText(row.scope?.surface?.display_name)

/** One Claude limit row as a window, or null when it carries no percent. Unknown meters are kept as other. */
function claudeWindow(row: ClaudeLimitRow): UsageWindow | null {
  if (typeof row.percent !== 'number' || !Number.isFinite(row.percent)) return null
  const resetsAt = trimmedText(row.resets_at)
  const scope = scopeName(row)
  if (row.kind === 'session') return { label: 'Session', kind: 'session', percentUsed: row.percent, resetsAt }
  if (row.kind === 'weekly_all' || row.kind === 'weekly_scoped') {
    return { label: scope ? `${scope} weekly` : 'Weekly', kind: 'weekly', percentUsed: row.percent, resetsAt }
  }
  return { label: scope ?? trimmedText(row.kind) ?? 'Limit', kind: 'other', percentUsed: row.percent, resetsAt }
}

/**
 * Claude's usage from the stdout of its `/usage` command: the last assistant line's report. Plan limit rows become
 * session and weekly windows; extra usage that is on adds monthly credits. A sign-in that reports neither (no plan on
 * this lane: an API key) is unavailable; rows none of which carries a percent, or a stream with no report at all, are
 * an error.
 */
export function parseClaudeUsage(stdout: string): ParsedUsage {
  let report: { rate_limits?: ClaudeRateLimits | null } | null = null
  for (const line of stdout.split('\n')) {
    const event = parseJsonObject<{ type?: unknown; usage_report?: unknown }>(line)
    if (event?.type === 'assistant' && isRecord(event.usage_report)) report = event.usage_report
  }
  if (!report) return failed('Claude did not return a usage report.')

  const rateLimits = isRecord(report.rate_limits) ? (report.rate_limits as ClaudeRateLimits) : null
  const rows = Array.isArray(rateLimits?.limits) ? rateLimits.limits.filter(isRecord) : []
  const windows = rows.flatMap((row) => claudeWindow(row) ?? [])
  const extra = rateLimits?.extra_usage
  if (extra?.is_enabled === true && typeof extra.utilization === 'number' && Number.isFinite(extra.utilization)) {
    windows.push({ label: 'Monthly credits', kind: 'monthly', percentUsed: extra.utilization, resetsAt: null })
  }
  if (rows.length > 0 && windows.length === 0) return failed('Claude sent usage limits Orbit could not read.')
  return fromWindows(windows, 'Claude reports no plan limits for this sign-in.')
}

// Codex: the rate-limit snapshot of the app-server's `account/rateLimits/read` response or `account/rateLimits/updated`
// notification.

const SESSION_MINS = 300
const WEEK_MINS = 7 * 24 * 60

function codexWindow(w: RateLimitWindow): UsageWindow {
  const mins = w.windowDurationMins
  const resetsAt = isoFromSeconds(w.resetsAt)
  if (mins === SESSION_MINS) return { label: 'Session', kind: 'session', percentUsed: w.usedPercent, resetsAt }
  if (mins === WEEK_MINS) return { label: 'Weekly', kind: 'weekly', percentUsed: w.usedPercent, resetsAt }
  const label = mins === null ? 'Limit' : mins % 60 === 0 ? `${mins / 60}h window` : `${mins}m window`
  return { label, kind: 'other', percentUsed: w.usedPercent, resetsAt }
}

/**
 * Codex's usage from its rate-limit snapshot: the primary and secondary windows, a five-hour window as the session and
 * a seven-day one as the week. With no weekly window the secondary is the headline, whatever its length.
 */
export function parseCodexRateLimits({ primary, secondary }: RateLimitSnapshot): ParsedUsage {
  const windows = [primary, secondary].flatMap((w) => (w ? [codexWindow(w)] : []))
  const weekly = windows.find((w) => w.kind === 'weekly')
  const headline = weekly ?? (secondary ? windows[windows.length - 1]! : pickHeadline(windows))
  return fromWindows(windows, 'Codex reports no rate limits for this sign-in.', headline)
}

// Gemini: `agy usage --json` lists quota groups, each with buckets of remaining fraction.

interface AgyBucket {
  name?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

interface AgyReport {
  status?: unknown
  response?: unknown
  command?: { data?: { groups?: { name?: unknown; buckets?: unknown }[] } }
}

const UNREADABLE = 'Gemini returned a usage report Orbit could not read.'

/**
 * What agy says, on stderr with exit 1 and no report, for an account it has no quota for: one billed as it goes (a
 * Cloud project or an API key), which has no limits to show (probed with agy on 2026-12-09). fetchAgyUsage reads it.
 */
export const AGY_NO_LIMITS = {
  match: /no quota summary is available/i,
  reason: 'agy reports no quota for this account: it is billed as it goes, with no usage limits.',
}

/**
 * Gemini's usage from the stdout of `agy usage --json`: one window per bucket, percent used being one minus the
 * remaining fraction. A weekly bucket is labelled by its group ("Gemini Models weekly"). A failed command is an error
 * carrying the first line of agy's own message, and so are buckets none of which carries a remaining fraction.
 */
export function parseAgyUsage(stdout: string): ParsedUsage {
  const report = parseJsonObject<AgyReport>(stdout.trim())
  if (!report || Array.isArray(report)) return failed(UNREADABLE)
  if (report.status !== 'SUCCESS') {
    const message = typeof report.response === 'string' ? trimmedText(report.response.split('\n')[0]) : null
    return failed(message ?? 'Gemini could not report usage.')
  }
  const groups = report.command?.data?.groups
  if (!Array.isArray(groups)) return failed(UNREADABLE)

  const windows: UsageWindow[] = []
  let listed = false
  for (const group of groups.filter(isRecord)) {
    const groupName = trimmedText(group.name) ?? 'Gemini'
    const buckets = Array.isArray(group.buckets) ? (group.buckets as unknown[]).filter(isRecord) : []
    for (const bucket of buckets as AgyBucket[]) {
      listed = true
      if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue
      const percentUsed = Math.round((1 - bucket.remaining_fraction) * 100)
      const resetsAt = trimmedText(bucket.reset_time)
      const period = trimmedText(bucket.window)
      const kind: UsageKind = period === 'weekly' ? 'weekly' : 'other'
      windows.push({ label: period ? `${groupName} ${period}` : groupName, kind, percentUsed, resetsAt })
    }
  }
  if (listed && windows.length === 0) return failed(UNREADABLE)
  return fromWindows(windows, 'Gemini reports no usage limits for this sign-in.')
}
