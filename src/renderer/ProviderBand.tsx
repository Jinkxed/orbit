import { InputControlItem, Text, type TextTone } from '@orbit/design-system'
import type { ReactNode } from 'react'
import { HOST_COLOR, HostMark, type HostKey } from './board/brands'
import styles from './Settings.module.css'

/**
 * The row heading a band in Settings > Providers (an agent CLI's, or OpenRouter's): its mark in its host's colour, its
 * name, what is known of it (`note`), and its Show box, which `last` disables (the last provider shown cannot be hidden).
 */
export function BandHeader({
  host,
  name,
  note,
  shown,
  last = false,
  onShow,
}: {
  host: HostKey
  name: string
  note: ReactNode
  shown: boolean
  last?: boolean
  onShow(show: boolean): void
}) {
  return (
    <div className={styles.row}>
      <span className={styles.providerName}>
        <span className={styles.mark} style={{ color: HOST_COLOR[host] }}>
          <HostMark provider={host} size={16} />
        </span>
        <Text variant="body-sm" tone="secondary">
          {name}
        </Text>
        {note}
      </span>
      <InputControlItem
        variant="checkbox"
        className={styles.show}
        label={
          <Text as="span" variant="body-sm" tone="inherit">
            Show
          </Text>
        }
        aria-label={`Show ${name}`}
        state={shown ? 'selected' : 'enabled'}
        disabled={last}
        onToggle={() => onShow(!shown)}
      />
    </div>
  )
}

/** One line of a band's usage grid: its label, its amount (in `tone`), and what follows it (a reset), or nothing. */
export function UsageLine({ label, amount, tone = 'secondary', after = '' }: { label: string; amount: string; tone?: TextTone; after?: string }) {
  return (
    <>
      <Text variant="body-sm" tone="tertiary">
        {label}
      </Text>
      <Text variant="body-sm" tone={tone}>
        {amount}
      </Text>
      <Text variant="body-sm" tone="tertiary">
        {after}
      </Text>
    </>
  )
}
