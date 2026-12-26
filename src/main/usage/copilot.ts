import { isRecord } from '../../shared/guards'
import type { UsageKind, UsageWindow } from '../../shared/usage'
import { scratchFolder } from '../housekeeping/types'
import { parseJsonObject } from '../jsonl'
import { resolveCopilotBin } from '../providers/copilot/binary'
import { COPILOT_FLAGS } from '../providers/copilot/protocol'
import { copilotHome } from '../providers/copilot/record'
import { runCli, USAGE_TIMEOUT_MS, type Runner } from './fetch'
import { failed, type ParsedUsage } from './parse'

const NO_QUOTA = 'Copilot CLI did not report an allowance for this account.'
const READ_FAILED = 'Could not check Copilot usage. Check your CLI version and sign-in in Terminal.'
const REQUEST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} })

function reset(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Date.parse(value) > Date.now()) return value
  if (typeof value === 'number' && value > Date.now() && Number.isFinite(new Date(value).getTime())) return new Date(value).toISOString()
  return null
}

function windowKind(id: string, duration: unknown, name: unknown): UsageKind {
  if (duration === 'P1W' || duration === 'P7D' || name === 'Weekly' || id === 'weekly') return 'weekly'
  if (duration === 'PT5H' || name === 'Session' || id === 'session') return 'session'
  if (duration === 'P1M' || name === 'Monthly' || id === 'premium_interactions') return 'monthly'
  return 'other'
}

const labels = new Map([['premium_interactions', 'Plan'], ['chat', 'Chat'], ['completions', 'Completions']])
const periods = { weekly: 'Weekly', session: 'Session', monthly: 'Monthly', other: 'Allowance' }

/** The SDK reports percentages remaining. Its legacy request counters alone don't establish a billing unit. */
export function parseCopilotQuota(result: unknown): ParsedUsage {
  if (!isRecord(result)) return failed(READ_FAILED)
  const windowsByMeter = new Map<string, UsageWindow>()
  const labelCounts = new Map<string, number>()
  function add(id: string, kind: UsageKind, remaining: unknown, resetsAt: string | null) {
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return
    const key = `${kind}:${id}`
    const percentUsed = 100 - remaining
    const existing = windowsByMeter.get(key)
    if (existing) {
      if (percentUsed > existing.percentUsed) windowsByMeter.set(key, { ...existing, percentUsed, resetsAt })
      return
    }
    const baseLabel = kind === 'weekly' || kind === 'session' ? periods[kind] : labels.get(id) ?? periods[kind]
    const count = (labelCounts.get(baseLabel) ?? 0) + 1
    labelCounts.set(baseLabel, count)
    const label = count === 1 ? baseLabel : `${baseLabel} ${count}`
    windowsByMeter.set(key, { label, kind, percentUsed, showRemaining: true, resetsAt })
  }
  if (Array.isArray(result.meters)) {
    for (const meter of result.meters) {
      if (!isRecord(meter) || typeof meter.id !== 'string' || meter.unlimited !== false) continue
      const kind = windowKind(meter.id, meter.windowDuration, meter.windowDisplayName)
      add(meter.id, kind, meter.percentRemaining, reset(meter.resetsAt))
    }
  }
  // Older GitHub CLIs expose only monthly snapshots. Never mix a different provider's balances into a report.
  const details = isRecord(result.details) ? result.details : null
  const snapshots = details?.provider === 'copilot' && isRecord(details.snapshots) ? details.snapshots : result.quotaSnapshots
  if (!windowsByMeter.size && (!details || details.provider === 'copilot') && isRecord(snapshots)) {
    for (const id of labels.keys()) {
      const snapshot = snapshots[id]
      if (!isRecord(snapshot) || snapshot.isUnlimitedEntitlement !== false || snapshot.entitlementRequests === -1) continue
      add(id, 'monthly', snapshot.remainingPercentage, reset(snapshot.resetDate ?? snapshot.resetDateEpochMs))
    }
  }
  // Surface the closest limit, including a short window that would otherwise hide behind the monthly budget.
  const windows = [...windowsByMeter.values()]
  const headline = windows.reduce<UsageWindow | null>((best, w) => !best || w.percentUsed > best.percentUsed ? w : best, null)
  return headline ? { state: 'ok', windows, headline } : failed(NO_QUOTA, 'unavailable')
}

/** Query the installed CLI's default account over the SDK stdio transport. No ACP prompt or session is created. */
export async function fetchCopilotUsage(signal: AbortSignal, profile = copilotHome(), run: Runner = runCli): Promise<ParsedUsage> {
  const env = { ...process.env }
  if (signal.aborted || profile !== copilotHome(env)) return failed(READ_FAILED)
  const scratch = scratchFolder()
  try {
    const bin = await resolveCopilotBin(env)
    const raw = await run(bin, ['--headless', '--stdio', ...COPILOT_FLAGS, '--disable-builtin-mcps'], {
      env, signal, cwd: scratch.path, timeoutMs: USAGE_TIMEOUT_MS,
      request: `Content-Length: ${Buffer.byteLength(REQUEST)}\r\n\r\n${REQUEST}`,
    })
    if (profile !== copilotHome() || env.ORBIT_COPILOT_BIN !== process.env.ORBIT_COPILOT_BIN) return failed(READ_FAILED)
    const response = parseJsonObject<Record<string, unknown>>(raw)
    if (response?.id !== 1 || response.jsonrpc !== '2.0') return failed(READ_FAILED)
    if (response.error) {
      const e = response.error
      if (isRecord(e) && typeof e.message === 'string' && /not authenticated|not signed in|not logged in/i.test(e.message))
        return failed('Run copilot login in Terminal to check usage.', 'unavailable')
      return failed(READ_FAILED)
    }
    return parseCopilotQuota(response.result)
  } catch {
    // Server diagnostics can contain account information. Only fixed messages reach the window.
    return failed(READ_FAILED)
  } finally {
    scratch.remove()
  }
}
