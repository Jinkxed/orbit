import type { CopilotUsage } from '../../shared/cost'
import { isRecord, isUuid } from '../../shared/guards'
import { parseJsonObject } from '../jsonl'

/** The usage and accounting position of one version 1 Copilot event log at the scan's saved byte offset. */
export interface CopilotReaderState {
  /** Digest of the complete lines through the saved offset. */
  digest?: string
  /** The CLI profile that owns this journal, also retained for a deferred close. */
  profile?: string
  usage?: CopilotUsage
  /** The UUID verified in the first line. A resumed scan without a verified header cannot attribute usage. */
  owner?: string
  /** The highest receipt or shutdown watermark for this owner. Version 1 receipts are read in sequence order. */
  sequence?: number
  /** Accumulate in the reported unit. Null means some calls lack verified credit amounts. */
  nanoAiu?: number | null
}

const TOKENS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const NANO_AIU_PER_CREDIT = 1_000_000_000

function amount(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function tokens(data: Record<string, unknown>, keepZero: boolean): CopilotUsage {
  const usage: CopilotUsage = {}
  for (const key of TOKENS) {
    const value = count(data[key])
    if (value !== undefined && (value > 0 || keepZero)) usage[key] = value
  }
  return usage
}

function addTokens(total: CopilotUsage, added: CopilotUsage): void {
  for (const key of TOKENS) {
    const value = added[key]
    if (value === undefined) continue
    const next = count((total[key] ?? 0) + value)
    if (next !== undefined) total[key] = next
  }
}

function snapshotTokens(metrics: unknown): CopilotUsage {
  const total: CopilotUsage = {}
  if (!isRecord(metrics)) return total
  for (const model of Object.values(metrics)) {
    if (!isRecord(model) || !isRecord(model.usage)) continue
    const usage = model.usage
    // Shutdown fills missing model counters with zeros, including for calls that supplied no token counts.
    const measured = TOKENS.some(key => (count(usage[key]) ?? 0) > 0)
    if (measured) addTokens(total, tokens(usage, true))
  }
  return total
}

/** Reads only durable usage receipts and cumulative shutdown accounting from an owned Copilot event log. */
export class CopilotUsageReader {
  private needsHeader: boolean
  private owner?: string
  private sequence?: number
  private nanoAiu?: number | null
  private usage: CopilotUsage = {}

  constructor(private readonly nativeRef: string, prior?: CopilotReaderState) {
    this.needsHeader = prior === undefined
    if (!isUuid(nativeRef) || prior?.owner !== nativeRef) return
    this.owner = nativeRef
    this.sequence = count(prior.sequence)
    this.nanoAiu = prior.nanoAiu === null ? null : amount(prior.nanoAiu)
    if (isRecord(prior.usage)) {
      this.usage = tokens(prior.usage, true)
      const premiumRequests = amount(prior.usage.premiumRequests)
      if (premiumRequests !== undefined) this.usage.premiumRequests = premiumRequests
    }
  }

  feed(text: string): void {
    if (this.needsHeader) {
      this.needsHeader = false
      const header = parseJsonObject<unknown>(text)
      if (isUuid(this.nativeRef) && isRecord(header) && header.type === 'session.start' && isRecord(header.data) &&
          header.data.sessionId === this.nativeRef && header.data.version === 1) this.owner = this.nativeRef
      return
    }
    if (!this.owner || !(text.includes('"session.usage_record"') || text.includes('"session.shutdown"'))) return
    const event = parseJsonObject<unknown>(text)
    if (!isRecord(event) || !isRecord(event.data)) return
    if (event.type === 'session.usage_record') this.receipt(event.data.usage)
    if (event.type === 'session.shutdown') this.shutdown(event.data, this.owner)
  }

  state(): CopilotReaderState {
    if (!this.owner) return {}
    const usage = { ...this.usage }
    if (typeof this.nanoAiu === 'number') usage.credits = this.nanoAiu / NANO_AIU_PER_CREDIT
    return {
      owner: this.owner,
      ...(this.sequence !== undefined && { sequence: this.sequence }),
      ...(this.nanoAiu !== undefined && { nanoAiu: this.nanoAiu }),
      ...(Object.keys(usage).length > 0 && { usage }),
    }
  }

  private receipt(data: unknown): void {
    if (!isRecord(data) || !isRecord(data.accounting) || data.accounting.sourceSessionId !== this.owner) return
    const sequence = count(data.accounting.sequence)
    const previous = this.sequence ?? 0
    if (sequence === undefined || sequence <= previous) return

    const hasTokenTotals = count(data.inputTokens) !== undefined || count(data.outputTokens) !== undefined
    const usage = tokens(data, hasTokenTotals)
    const status = data.aiCreditsStatus
    const nanoAiu = status === 'complete' && isRecord(data.copilotUsage) ? amount(data.copilotUsage.totalNanoAiu) : undefined
    if (!Object.keys(usage).length && nanoAiu === undefined && status !== 'unavailable' && status !== 'partial') return
    this.sequence = sequence
    addTokens(this.usage, usage)

    if (this.nanoAiu === null) return
    this.nanoAiu = nanoAiu !== undefined && sequence === previous + 1
      ? amount((this.nanoAiu ?? 0) + nanoAiu) ?? null : null
  }

  private shutdown(data: Record<string, unknown>, owner: string): void {
    if (data.sessionId !== undefined && data.sessionId !== owner) return
    const marks = data.usageAccountingWatermarks
    let sequence: number | undefined
    if (marks === undefined) {
      // A legacy snapshot can establish a baseline before receipts begin. Without a watermark its later overlap is unknown.
      if (this.sequence !== undefined) return
    } else {
      // A fork may carry another session's receipts. A total combining sources cannot be attributed to this one.
      if (!isRecord(marks)) return
      const sources = Object.keys(marks)
      if (sources.length > 1 || (sources.length === 1 && sources[0] !== owner)) return
      sequence = sources.length === 0 ? 0 : count(marks[owner])
      if (sequence === undefined || sequence < (this.sequence ?? 0)) return
    }

    const snapshot = isRecord(data.accountingSnapshot) ? data.accountingSnapshot : undefined
    const next = snapshotTokens(snapshot?.modelMetrics ?? data.modelMetrics)
    const premiumRequests = amount(snapshot?.totalPremiumRequestCost ?? data.totalPremiumRequests)
    // The CLI also writes zero as the default when it has no premium-request accounting to report.
    if (premiumRequests !== undefined && premiumRequests > 0) next.premiumRequests = premiumRequests

    // GitHub's Unified Agent Session Specification defines complete as covering every observed call and
    // nano-AIU as one billionth of a credit. Only the native accounting snapshot attests to coverage.
    const status = snapshot?.aiCreditsStatus
    const nanoAiu = status === 'complete' ? amount(snapshot?.totalNanoAiu) : undefined
    const verifiedNanoAiu = data.totalNanoAiu === undefined || data.totalNanoAiu === nanoAiu ? nanoAiu : undefined
    const incomplete = status === 'partial' || status === 'unavailable'
    if (!Object.keys(next).length && verifiedNanoAiu === undefined && !incomplete) return

    // Cumulative counters cannot erase previously measured usage if the snapshot supplies only a subtotal.
    for (const key of [...TOKENS, 'premiumRequests'] as const) {
      const value = next[key]
      if (value !== undefined && value >= (this.usage[key] ?? 0)) this.usage[key] = value
    }
    if (verifiedNanoAiu !== undefined) this.nanoAiu = verifiedNanoAiu
    else if (incomplete || status === 'complete' || sequence !== this.sequence || sequence === undefined) this.nanoAiu = null
    this.sequence = sequence
  }
}
