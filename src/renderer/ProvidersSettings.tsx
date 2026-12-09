import { Button, InputControlItem, Text } from '@orbit/design-system'
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { effectiveHidden, installedAgents } from '../shared/agents'
import type { AgentPresence } from '../shared/agents'
import { isChromeProvider } from '../shared/chrome'
import { errorMessage } from '../shared/errors'
import { isRemoteControlProvider } from '../shared/remoteControl'
import { CLI_PROVIDERS } from '../shared/types'
import type { CliProvider, OrbitBridge } from '../shared/types'
import { severityOf } from '../shared/usage'
import type { ProviderUsage, UsageWindow } from '../shared/usage'
import { AgentStatus } from './AgentActions'
import { HOST_COLOR, HostMark } from './board/brands'
import { ChromeLine } from './ChromeSettings'
import { CoworkSetupBlock } from './CoworkSetup'
import { SettingsError } from './HousekeepingPicker'
import { PROVIDER_NAME } from '../shared/providerNames'
import { ModelsSettings } from './ModelsSettings'
import { RemoteControlLine } from './RemoteControlSettings'
import styles from './Settings.module.css'
import { useAgents } from './state/useAgents'
import { useNow } from './state/useNow'
import { saveFailed } from './state/useSettingsChoice'
import { failedLine, SEVERITY_TONE, windowParts } from './usage/format'
import { useUsage } from './usage/useUsage'

const PRESENCE: Record<AgentPresence, string> = { installed: 'Installed', missing: 'Not found', unknown: 'Could not check' }

/** How often the resets' weekday-or-date wording is brought up to date. */
const RESET_TICK_MS = 60_000

/**
 * The Providers section of Settings: each provider in order with its brand mark, whether detection found it (with
 * Install while it is missing, for Claude, Sign in while signed out, and Update while Claude Code or Antigravity is
 * installed: Codex updates with the ChatGPT app), a Show
 * checkbox, and under it the usage its CLI last reported (every window, how much is used, when it resets) or why there
 * is none. Turning Show off stores the provider in `providers.hidden` (useAgents' setHidden), which hides it everywhere
 * at once (pickers, setup, defaults, the usage corner); the last installed provider still shown cannot be hidden, so
 * Orbit always has an agent. Usage comes from the UsageProvider; main reads it again itself after a provider is hidden
 * or shown, and after Check again's fresh detection. Claude and ChatGPT each have a Chrome line under that (ChromeLine), and
 * Check again looks for Google Chrome again too; then a Phone line (RemoteControlLine), whether their sessions open from
 * the maker's phone app. Every shown, installed provider ends with its Models checklist (ModelsSettings), which models
 * its pickers list; Claude's, on a Mac with Cowork data, with its Cowork line (CoworkSetupBlock).
 */
export function ProvidersSettings({
  settings,
  chrome,
  cowork,
  remoteControl,
}: {
  settings: OrbitBridge['settings']
  chrome: OrbitBridge['chrome']
  cowork: OrbitBridge['cowork']
  remoteControl: Pick<OrbitBridge, 'remoteControl' | 'onChange'>
}) {
  const { raw, hidden, storedHidden, refresh, setHidden } = useAgents()
  const snapshot = useUsage() ?? {}
  const now = useNow(RESET_TICK_MS)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [chromeInstalled, setChromeInstalled] = useState<boolean | null>(null)
  // Whether Google Chrome is installed, for the Chrome lines; a failed check says so, as Check again's does.
  const readChrome = useCallback(() => chrome.installed().then(setChromeInstalled), [chrome])
  useEffect(() => {
    readChrome().catch((err: unknown) => setError(`Could not check for Google Chrome: ${errorMessage(err)}`))
  }, [readChrome])

  const installed = raw ? installedAgents(raw) : []
  /** Hiding `p` would leave no installed provider shown: it is installed and hiding it too would hide nothing in effect (effectiveHidden). */
  const lastShown = (p: CliProvider) => installed.includes(p) && effectiveHidden(raw, [...hidden, p]).length === 0

  /**
   * Stores the hidden set with `provider` shown or hidden, starting from the stored set rather than the one in effect, so
   * a provider shown only by the keep-one-visible fallback keeps its stored choice. Hiding an installed provider that the
   * fallback would show anyway (every other installed one is stored hidden) shows the other installed ones instead: the
   * click is the newer choice, and stored choices for providers not installed stay.
   */
  const setShown = (provider: CliProvider, show: boolean) => {
    setError(null)
    let next = CLI_PROVIDERS.filter((p) => (p === provider ? !show : storedHidden.includes(p)))
    if (!show && installed.includes(provider) && !effectiveHidden(raw, next).includes(provider)) {
      next = next.filter((p) => p === provider || !installed.includes(p))
    }
    setHidden(next).catch((err: unknown) => setError(saveFailed(err)))
  }

  const check = async () => {
    setChecking(true)
    setError(null)
    try {
      await Promise.all([refresh(), readChrome()])
    } catch (err) {
      setError(`Could not check: ${errorMessage(err)}`)
    } finally {
      setChecking(false)
    }
  }

  return (
    <>
      <div role="group" aria-label="Providers" className={styles.group}>
        {CLI_PROVIDERS.map((p) => {
          const shown = !hidden.includes(p)
          return (
            <Provider
              key={p}
              provider={p}
              presence={checking ? undefined : raw?.[p]}
              shown={shown}
              last={shown && lastShown(p)}
              usage={snapshot[p]}
              now={now}
              onShow={(show) => setShown(p, show)}
            >
              {isChromeProvider(p) && <ChromeLine provider={p} settings={settings} installed={chromeInstalled} />}
              {isRemoteControlProvider(p) && <RemoteControlLine provider={p} settings={settings} phone={remoteControl} />}
              <ModelsSettings provider={p} />
              {p === 'claude' && <CoworkSetupBlock cowork={cowork} layout="settings" />}
            </Provider>
          )
        })}
      </div>
      <div>
        <Button hierarchy="secondary" size="xs" disabled={checking} onClick={() => void check()}>
          {checking ? 'Checking' : 'Check again'}
        </Button>
      </div>
      {error && <SettingsError error={error} />}
    </>
  )
}

/**
 * One provider's band: its mark, name and what detection found (Checking while unknown or under way), with Install
 * while it is missing, Sign in while Claude is signed out, or Update while installed, and its Show box; a failed
 * install, update or sign-in (or what a finished update said) under the row; then, shown and installed, its usage and its lines (`children`).
 */
function Provider({
  provider,
  presence,
  shown,
  last,
  usage,
  now,
  onShow,
  children,
}: {
  provider: CliProvider
  presence: AgentPresence | undefined
  shown: boolean
  last: boolean
  usage: ProviderUsage | undefined
  now: number
  onShow(show: boolean): void
  children: ReactNode
}) {
  const name = PROVIDER_NAME[provider]
  return (
    <div role="group" aria-label={name} className={styles.provider}>
      <AgentStatus provider={provider} presence={presence} fallback={presence ? PRESENCE[presence] : 'Checking'} noteClassName={styles.providerNote} updatable>
        {(status) => (
          <div className={styles.row}>
            <span className={styles.providerName}>
              <span className={styles.mark} style={{ color: HOST_COLOR[provider] }}>
                <HostMark provider={provider} size={16} />
              </span>
              <Text variant="body-sm" tone="secondary">
                {name}
              </Text>
              {status}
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
        )}
      </AgentStatus>
      {shown && presence === 'installed' && <Usage usage={usage} now={now} />}
      {shown && presence === 'installed' && <div className={styles.lines}>{children}</div>}
    </div>
  )
}

/**
 * A shown, installed provider's usage: its windows, or why it has none, or that it has not been read yet. Windows kept
 * from an earlier good check say under them why the last check failed.
 */
function Usage({ usage, now }: { usage: ProviderUsage | undefined; now: number }) {
  if (!usage || (usage.state === 'ok' && usage.windows.length === 0))
    return (
      <Text variant="body-sm" tone="tertiary" className={styles.usageNote}>
        {usage ? 'No limits reported' : 'Usage not read yet'}
      </Text>
    )
  if (usage.state !== 'ok')
    return (
      <Text variant="body-sm" tone={usage.state === 'error' ? 'system-warning' : 'tertiary'} className={styles.usageNote}>
        {usage.reason ?? 'Usage is not available.'}
      </Text>
    )
  return (
    <div className={styles.usage}>
      {usage.windows.map((w) => (
        <Window key={`${w.kind}:${w.label}`} window={w} now={now} />
      ))}
      {usage.error && (
        <Text variant="body-sm" tone="system-warning" className={styles.usageFailed}>
          {failedLine(usage.error)}
        </Text>
      )}
    </div>
  )
}

/** One window's line: its label, how much is used (tinted from 75% and 90%), and when it resets. */
function Window({ window: w, now }: { window: UsageWindow; now: number }) {
  const { label, used, reset } = windowParts(w, now)
  return (
    <>
      <Text variant="body-sm" tone="tertiary">
        {label}
      </Text>
      <Text variant="body-sm" tone={SEVERITY_TONE[severityOf(w.percentUsed)]}>
        {used}
      </Text>
      <Text variant="body-sm" tone="tertiary">
        {reset ?? ''}
      </Text>
    </>
  )
}
