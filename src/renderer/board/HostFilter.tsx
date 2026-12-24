import { Button, HoverTooltip } from '@orbit/design-system'
import { useState } from 'react'
import { CLI_PROVIDERS, isCliProvider, type Provider } from '../../shared/types'
import { useAgents } from '../state/useAgents'
import styles from './Board.module.css'
import { HOST, HOST_COLOR, HostMark, OrbitManagedMark } from './brands'

const KEY = 'orbit.board.host'
const MANAGED = 'orbit.board.managed'
export type HostFilterState = ReturnType<typeof useHostFilter>

/**
 * Whether work on `provider` shows under the host filter `host` (null: every host): a provider's work shows under its
 * host's mark (HOST). The ChatGPT dot has no mark of its own: its work is OpenAI's, so it shows under Codex's.
 */
export const matchesHost = (host: Provider | null, provider: Provider): boolean => host === null || HOST[provider] === HOST[host]

/** The board's host filter, remembered across restarts. Storage can be unavailable; the board then starts unfiltered. */
export function useHostFilter() {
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
  const [managed, setManaged] = useState(() => {
    try { return localStorage.getItem(MANAGED) === '1' } catch { return false }
  })
  function setManagedOnly(value: boolean) {
    setManaged(value)
    try {
      if (value) localStorage.setItem(MANAGED, '1')
      else localStorage.removeItem(MANAGED)
    } catch {
      // As for hosts, the selection still works without storage.
    }
  }
  return { host, setHost: set, managed, setManagedOnly }
}

/**
 * Each host's mark (Anthropic, OpenAI, Google) as a single-choice filter: clicking one shows only that host's work,
 * clicking it again shows everything. Each mark is its brand's hue in the theme's accent (HOST_COLOR); once one is
 * chosen the others dim, so the board's state reads at a glance. A hidden provider has no mark, unless it is the one
 * chosen, which stays so the filter can be cleared. The marks are the agent CLIs'; the dot's work shows under OpenAI's
 * (matchesHost).
 */
export function HostFilter({ host, onChange, className }: { host: Provider | null; onChange(host: Provider | null): void; className?: string }) {
  const { hidden } = useAgents()
  return (
    <div role="group" aria-label="Filter by host" className={[styles.hostFilter, className ?? ''].filter(Boolean).join(' ')}>
      {CLI_PROVIDERS.filter((h) => h === host || !hidden.includes(h)).map((h) => {
        const on = host === h
        return (
          <HoverTooltip key={h} content={on ? 'Show all hosts' : `Show only ${HOST[h]}`} focusable={false}>
            <Button
              hierarchy="ghost"
              size="sm"
              iconOnly
              startIcon={<HostMark provider={h} size={15} />}
              data-host={h}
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

/** Ownership is independent of provider. Both Home and Agents can narrow to one host inside Orbit Managed. */
export function AgentFilters({ host, setHost, managed, setManagedOnly }: HostFilterState) {
  return (
    <div className={styles.agentFilters}>
      <HoverTooltip content={managed ? 'Clear Orbit filter' : 'Managed by Orbit'} focusable={false}>
        <Button hierarchy="ghost" size="sm" iconOnly startIcon={<OrbitManagedMark />} aria-label="Managed by Orbit"
          aria-pressed={managed} onClick={() => setManagedOnly(!managed)} />
      </HoverTooltip>
      <HostFilter host={host} onChange={setHost} />
    </div>
  )
}
