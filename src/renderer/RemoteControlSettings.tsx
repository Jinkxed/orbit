import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, DropdownSelect, Text } from '@orbit/design-system'
import { errorMessage } from '../shared/errors'
import { offUnlessOn, ON_OFF_OPTIONS } from '../shared/onOff'
import { REMOTE_CONTROL_KEYS, type RemoteControlPairing, type RemoteControlProvider, type RemoteControlStatus } from '../shared/remoteControl'
import type { ChangeEvent, OrbitBridge } from '../shared/types'
import { plural } from '../shared/text'
import { SettingsError } from './HousekeepingPicker'
import { PROVIDER_NAME } from './providerNames'
import styles from './Settings.module.css'
import { useBridgeRead } from './state/useBridgeRead'
import { useNow } from './state/useNow'
import { useSettingsChoice } from './state/useSettingsChoice'

type Phone = Pick<OrbitBridge, 'remoteControl' | 'onChange'>

/** What a provider's Phone line says under its control, on or off: where the conversations go while it is on. */
export const PHONE_DISCLOSURE: Record<RemoteControlProvider, string> = {
  claude: "While on, Anthropic keeps these sessions' conversations on its servers so the Claude app on your phone can show and answer them.",
  codex: "While on, OpenAI keeps these sessions' conversations on its servers so the ChatGPT app on your phone can show and answer them.",
}

/** What the line says about a provider's phone connection while its setting is on; null when there is nothing to add. */
export function phoneStatusLine(provider: RemoteControlProvider, status: RemoteControlStatus): string | null {
  switch (status.state) {
    case 'off':
      return null
    case 'on':
      return provider === 'claude' ? 'New and running sessions connect. Open Code in the Claude app on your phone.' : null
    case 'connecting':
      return 'Connecting.'
    case 'connected':
      return provider === 'codex' ? 'Connected. Open Codex in the ChatGPT app on your phone.' : null
    case 'in-use':
      return "Your phone reaches Codex through the ChatGPT app. Turn off Control this Mac in its Settings > Connections to use Orbit's."
    case 'unavailable':
    case 'error':
      return status.reason
  }
}

/** How long a pairing code still works, to the minute rounded up ("Works for 10 minutes"); null once it has expired. */
export function worksFor(expiresAt: string, now: number): string | null {
  const minutes = Math.ceil((Date.parse(expiresAt) - now) / 60_000)
  if (!(minutes > 0)) return null
  return `Works for ${plural(minutes, 'minute', 'minutes')}`
}

/**
 * A provider's Phone line under its row in Settings > Providers: whether its sessions can be opened from the maker's
 * phone app (REMOTE_CONTROL_KEYS, off unless turned on), where the connection stands (remoteControl.status, read again
 * on the provider's remoteControl change and its setting's), and, always, that the conversations are kept on the
 * maker's servers while it is on. Codex, with no phone paired, offers a pairing code (CodexPairing).
 */
export function RemoteControlLine({ provider, settings, phone }: { provider: RemoteControlProvider; settings: OrbitBridge['settings']; phone: Phone }) {
  const key = REMOTE_CONTROL_KEYS[provider]
  const read = useCallback(async (s: OrbitBridge['settings']): Promise<string> => (offUnlessOn(await s.get(key)) ? 'on' : 'off'), [key])
  const { value, ready, write, error } = useSettingsChoice(settings, 'off', read)
  const readStatus = useCallback(() => phone.remoteControl.status(provider), [phone, provider])
  const rereads = useMemo(() => changes(provider, key), [provider, key])
  const status = useBridgeRead(phone.onChange, readStatus, rereads)
  const on = value === 'on'
  const line = on && status ? phoneStatusLine(provider, status) : null
  return (
    <div className={styles.phone}>
      <div className={styles.line}>
        <Text variant="body-sm" tone="tertiary">
          Phone
        </Text>
        {ready && (
          <DropdownSelect
            name={`${PROVIDER_NAME[provider]} sessions on your phone`}
            options={ON_OFF_OPTIONS}
            value={value}
            onValueChange={(next) => write(next, [[key, next]])}
            size="xs"
            hierarchy="secondary"
          />
        )}
      </div>
      {line && (
        <Text variant="body-sm" tone={status?.state === 'error' ? 'system-warning' : 'secondary'} role="status">
          {line}
        </Text>
      )}
      <Text variant="body-sm" tone="tertiary">
        {PHONE_DISCLOSURE[provider]}
      </Text>
      {error && <SettingsError error={error} />}
      {provider === 'codex' && on && <CodexPairing phone={phone} />}
    </div>
  )
}

/** Whether a change event moves `provider`'s phone line: its remoteControl change, or its setting written. */
const changes = (provider: RemoteControlProvider, key: string) => (e: ChangeEvent) =>
  (e.kind === 'remoteControl' && e.provider === provider) || (e.kind === 'settings' && e.key === key)

/** Whether a change event can move the phones paired with Codex. */
const codexChanges = changes('codex', REMOTE_CONTROL_KEYS.codex)

/**
 * Codex's pairing, while its remote control is on: with no phone paired, a Pair a phone button that asks Codex for a
 * short-lived code, then the code and how long it still works. Once it expires the button comes back; once a phone
 * pairs (devices read again on Codex's remoteControl change) both go. With a phone paired, or when Codex cannot say, nothing.
 */
function CodexPairing({ phone }: { phone: Phone }) {
  const readDevices = useCallback(() => phone.remoteControl.devices(), [phone])
  const devices = useBridgeRead(phone.onChange, readDevices, codexChanges)
  const [pairing, setPairing] = useState<RemoteControlPairing | null>(null)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const expired = useCallback(() => setPairing(null), [])
  // A phone paired: its code is done, so a later unpairing offers the button, not this code again.
  const paired = (devices?.paired ?? 0) > 0
  useEffect(() => {
    if (paired) setPairing(null)
  }, [paired])
  if (devices?.paired !== 0) return null

  const pair = () => {
    setAsking(true)
    setError(null)
    phone.remoteControl.pair().then(
      (next) => setPairing(next),
      (err: unknown) => setError(`Could not pair: ${errorMessage(err)}`),
    ).finally(() => setAsking(false))
  }

  return (
    <div>
      {pairing ? (
        <PairingCode pairing={pairing} onExpired={expired} />
      ) : (
        <Button hierarchy="secondary" size="xs" disabled={asking} onClick={pair}>
          Pair a phone
        </Button>
      )}
      {error && <SettingsError error={error} />}
    </div>
  )
}

/** A pairing code and how long it still works, told every second; it calls `onExpired` once the code stops working. */
function PairingCode({ pairing, onExpired }: { pairing: RemoteControlPairing; onExpired(): void }) {
  const now = useNow(1000)
  const left = worksFor(pairing.expiresAt, now)
  useEffect(() => {
    if (left === null) onExpired()
  }, [left, onExpired])
  if (left === null) return null
  return (
    <div role="status">
      <Text variant="body-sm" tone="secondary">
        In the ChatGPT app on your phone, open Codex and enter this code:{' '}
        <Text as="span" variant="body-emphasis-sm" tone="primary">
          {pairing.code}
        </Text>
      </Text>
      <Text variant="body-sm" tone="tertiary">
        {left}
      </Text>
    </div>
  )
}
