import { HoverTooltip, Text } from '@orbit/design-system'
import { PROVIDERS } from '../../shared/types'
import { severityOf, type ProviderUsage, type UsageKind } from '../../shared/usage'
import { HOST_COLOR, HostMark } from '../board/brands'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { useNow } from '../state/useNow'
import { checkedLine, failedLine, SEVERITY_TONE, windowLine } from './format'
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
 * Every shown provider's usage in the content area's bottom-right corner, where the view leaves the space empty: each
 * provider's mark and the percent of its headline window used, tinted from 75% (warning) and 90% (critical), or ∞ for a
 * sign-in that reports no limits (pay as you go), or "!" when the read failed. Hovering or focusing one lists every
 * window with its reset, or why there is no figure, and why the last check failed when the figure is kept from an
 * earlier one. Main's snapshot holds only installed providers Chad has not hidden; one with no usage read yet has no
 * item, and with none there is no corner. Narrow areas stack the items, and an area too narrow to keep them clear of
 * the composer leaves them out (UsageCorner.module.css). `hidden` while something covers the view (Settings, setup),
 * keeping what it read.
 * `footer` on a view with no composer (Tasks, Agents, Sites): there is no empty corner beside a composer to sit in, so
 * the items take a row of their own under the view, and the view's last rows scroll clear of them, not under them.
 */
export function UsageCorner({ hidden = false, footer = false }: { hidden?: boolean; footer?: boolean }) {
  const usage = useUsage()
  const now = useNow(CHECKED_TICK_MS)
  const shown = usage ? PROVIDERS.flatMap((p) => usage[p] ?? []) : []
  if (shown.length === 0) return null
  return (
    <div className={footer ? styles.footer : styles.frame} hidden={hidden}>
      <div role="group" aria-label="Usage" className={footer ? styles.row : styles.corner}>
        {shown.map((u) => (
          <UsageItem key={u.provider} usage={u} now={now} />
        ))}
      </div>
    </div>
  )
}

function UsageItem({ usage, now }: { usage: ProviderUsage; now: number }) {
  const name = PROVIDER_NAME[usage.provider]
  const { headline } = usage
  const percent = headline ? Math.round(headline.percentUsed) : null
  const failed = usage.state === 'error'
  const label = headline
    ? `${name}: ${percent}% of ${OF[headline.kind]} used`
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
