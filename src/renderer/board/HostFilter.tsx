import { Button, HoverTooltip } from '@orbit/design-system'
import { useState } from 'react'
import { CLI_PROVIDERS, isCliProvider, type Provider } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import styles from './Board.module.css'
import { HOST, HOST_COLOR, HostMark } from './brands'

const KEY = 'orbit.board.host'

/** The host shown (null for every host) and its setter. */
export type HostFilterState = [Provider | null, (host: Provider | null) => void]

/**
 * Whether work on `provider` shows under the host filter `host` (null: every host): a provider's work shows under its
 * host's mark (HOST). The ChatGPT dot has no mark of its own: its work is OpenAI's, so it shows under Codex's.
 */
export const matchesHost = (host: Provider | null, provider: Provider): boolean => host === null || HOST[provider] === HOST[host]

/** The board's host filter, remembered across restarts. Storage can be unavailable; the board then starts unfiltered. */
export function useHostFilter(): HostFilterState {
  const [host, setHost] = useState<Provider | null>(() => {
    try {
      const saved = localStorage.getItem(KEY)
      return isCliProvider(saved) ? saved : null
    } catch {
      return null
    }
  })
  const set = (next: Provider | null) => {
    setHost(next)
    try {
      if (next) localStorage.setItem(KEY, next)
      else localStorage.removeItem(KEY)
    } catch {
      // Not remembered; the filter still applies for this session.
    }
  }
  return [host, set]
}

/**
 * Each host's mark (Anthropic, OpenAI, Google) as a single-choice filter: clicking one shows only that host's work,
 * clicking it again shows everything. Each mark is its brand's hue in the theme's accent (HOST_COLOR); once one is
 * chosen the others dim, so the board's state reads at a glance. A hidden provider has no mark, unless it is the one
 * chosen, which stays so the filter can be cleared. The marks are the agent CLIs'; the dot's work shows under OpenAI's
 * (matchesHost).
 */
export function HostFilter({ host, onChange, shown = true }: { host: Provider | null; onChange(host: Provider | null): void; shown?: boolean }) {
  const { hidden } = useAgents()
  return (
    // Not shown, it keeps its place (out of sight, reach and the accessibility tree), so what sits beside it holds still.
    <div role="group" aria-label="Filter by host" className={styles.hostFilter} style={shown ? undefined : { visibility: 'hidden' }}>
      {CLI_PROVIDERS.filter((h) => h === host || !hidden.includes(h)).map((h) => {
        const on = host === h
        return (
          <HoverTooltip key={h} content={on ? 'Show all hosts' : `Show only ${HOST[h]}`} focusable={false}>
            <Button
              hierarchy="ghost"
              size="sm"
              iconOnly
              startIcon={<HostMark provider={h} size={15} />}
              aria-label={`${HOST[h]} only`}
              aria-pressed={on}
              className={host && !on ? styles.hostOff : undefined}
              style={{ color: HOST_COLOR[h] }}
              onClick={() => onChange(on ? null : h)}
            />
          </HoverTooltip>
        )
      })}
    </div>
  )
}
