import { useLayoutEffect, useRef } from 'react'
import { CalendarPlus, RefreshCw } from 'lucide-react'
import { HoverTooltip, Text, TooltipButton } from '@orbit/design-system'
import { PROVIDERS } from '../../shared/types'
import { severityOf, type ProviderUsage, type UsageKind } from '../../shared/usage'
import { HOST_COLOR, HostMark } from '../board/brands'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { useNow } from '../state/useNow'
import { checkedLine, failedLine, SEVERITY_TONE, windowLine } from './format'
import { RatioChip } from './RatioChip'
import { followTerminal } from './terminalHeight'
import { useWeekHours } from './useWeekHours'
import { useUsage } from './useUsage'
import styles from './UsageCorner.module.css'

/** What a headline window's percent is a share of, as its item's name says it. */
const OF: Record<UsageKind, string> = {
  weekly: 'weekly limit',
  monthly: 'monthly credits',
  session: 'session limit',
  other: 'limit',
}

/** How often "Checked 2m ago" moves on while the corner sits there. */
const CHECKED_TICK_MS = 60_000

/**
 * The weekly ratio followed by every shown provider's usage in the content area's bottom-right corner: each
 * provider's mark and the percent of its headline window used, tinted from 75% (warning) and 90% (critical), or ∞ for a
 * sign-in that reports no limits (pay as you go), or "!" when the read failed. Hovering or focusing one lists every
 * window with its reset, or why there is no figure, and why the last check failed when the figure is kept from an
 * earlier one. Main's snapshot holds only installed providers Chad has not hidden; one with no usage read yet has no
 * item. Narrow areas wrap the items, then give them their own row below the composer (UsageCorner.module.css).
 * `hidden` while something covers the view (Settings, setup), keeping what it read.
 * `footer` on a view with no composer (Agents, Sites): there is no empty corner beside a composer to sit in, so
 * the items take a row of their own under the view, and the view's last rows scroll clear of them, not under them.
 */
export function UsageCorner({ hidden = false, footer = false, onSchedule }: { hidden?: boolean; footer?: boolean; onSchedule?(): void }) {
  const usage = useUsage()
  const hours = useWeekHours()
  const now = useNow(CHECKED_TICK_MS)
  const shown = usage ? PROVIDERS.flatMap((p) => p === 'copilot' && !usage[p]?.headline ? [] : usage[p] ?? []) : []
  const visible = !!hours || shown.length > 0
  const row = useRef<HTMLDivElement>(null)
  // Only the part floating beside the composer needs a band. When usage takes its own row the
  // frame is as tall as the figures. Observe both so a layout switch with identical text still counts.
  useLayoutEffect(() => {
    const figures = row.current
    const frame = figures?.parentElement
    const area = frame?.parentElement
    if (!figures || !frame || !area || footer) return
    const stopFollowing = followTerminal(figures)
    const measure = () => area.style.setProperty('--usage-height', `${figures.offsetHeight - frame.offsetHeight}px`)
    const observer = new ResizeObserver(measure)
    observer.observe(figures)
    observer.observe(frame)
    return () => {
      observer.disconnect()
      stopFollowing()
      area.style.removeProperty('--usage-height')
    }
  }, [visible, footer])
  if (!visible) return null
  return (
    <div className={footer ? styles.footer : styles.frame} hidden={hidden}>
      <div ref={row} role="group" aria-label="Usage" className={footer ? styles.row : styles.corner}>
        {hours && (hours === 'unset' || 'retry' in hours
          ? <ScheduleButton retry={hours !== 'unset'} onClick={hours === 'unset' ? onSchedule : hours.retry} />
          : <RatioChip hours={hours} />)}
        {shown.map((u) => (
          <UsageItem key={u.provider} usage={u} now={now} />
        ))}
      </div>
    </div>
  )
}

function ScheduleButton({ retry, onClick }: { retry: boolean; onClick?: () => void }) {
  const label = retry ? 'Work schedule unavailable. Try again' : 'Set your work schedule to see the agent hours ratio'
  const Icon = retry ? RefreshCw : CalendarPlus
  return (
    <TooltipButton className={styles.unset} aria-label={label} tooltip={label} onClick={onClick}>
      <Icon size={16} aria-hidden />
    </TooltipButton>
  )
}

function UsageItem({ usage, now }: { usage: ProviderUsage; now: number }) {
  const name = PROVIDER_NAME[usage.provider]
  const { headline } = usage
  const percent = headline ? Math.round(headline.percentUsed) : null
  const failed = usage.state === 'error'
  const label = headline
    ? `${name}: ${percent}% of ${usage.provider === 'copilot' ? headline.label : OF[headline.kind]} used`
    : `${name}: ${failed ? 'usage could not be read' : 'no usage limits'}`
  const detail = usage.windows.map((w) => windowLine(w, now))
  const reason = usage.reason ?? (detail.length === 0 ? 'No usage limits reported.' : null)
  const severity = percent === null ? null : severityOf(percent)
  return (
    <HoverTooltip
      inline
      aria-label={label}
      className={styles.item}
      content={
        <>
          <div>{name}</div>
          {detail.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
          {reason && <div>{reason}</div>}
          {usage.error && <div>{failedLine(usage.error)}</div>}
          <div>{checkedLine(usage.checkedAt, now)}</div>
        </>
      }
    >
      <span className={styles.mark} style={percent === null ? undefined : { color: HOST_COLOR[usage.provider] }}>
        <HostMark provider={usage.provider} size={14} />
      </span>
      {/* Emphasis: the body-sm size at the corner's medium weight. */}
      <Text as="span" variant="body-emphasis-sm" tone={severity ? SEVERITY_TONE[severity] : 'tertiary'} className={styles.value} aria-hidden>
        {/* ∞: a sign-in that reports no limits (pay as you go) has no cap to near. */}
        {percent !== null ? `${percent}%` : failed ? '!' : '\u221E'}
      </Text>
    </HoverTooltip>
  )
}
