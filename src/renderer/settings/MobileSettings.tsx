import { Button, Text } from '@orbit/design-system'
import { Laptop, LockKeyhole, QrCode, RefreshCw, Smartphone } from 'lucide-react'
import { useCallback } from 'react'
import type { ChangeEvent, MobileAction, MobileState, OrbitBridge } from '../../shared/types'
import { SettingsError } from './HousekeepingPicker'
import { useAction } from '../state/useAction'
import { useBridgeRead } from '../state/useBridgeRead'
import styles from './MobileSettings.module.css'

const mobileChanged = (event: ChangeEvent) => event.kind === 'mobile'

const copy: Record<MobileState, [string, string]> = {
  off: ['Pair with Orbit Home', 'Use Orbit on your iPhone. No Orbit account required.'],
  pairing: ['Pairing in progress', 'Finish in the pairing window on this Mac.'],
  restoring: ['Reconnecting to your iPhone…', 'Orbit is restoring your saved pairing.'],
  offline: ['Connection unavailable', 'Your pairing is saved. Check the network on this Mac and try again.'],
  home: ['iPhone paired with Orbit Home', 'Your iPhone can open cards, reply and start sessions.'],
  session: ['iPhone paired with one session', 'To use Orbit Home, revoke access here, then choose Forget Mac on your iPhone and pair again.'],
  unavailable: ['Pairing unavailable', 'This build doesn’t support iPhone pairing. Install the latest Mac release of Orbit.'],
}

export function MobileSettings({ bridge }: { bridge: Pick<OrbitBridge, 'mobile' | 'onChange'> }) {
  const read = useCallback(() => bridge.mobile.status().catch(() => 'failed' as const), [bridge])
  const status = useBridgeRead(bridge.onChange, read, mobileChanged)
  const { busy, error, run } = useAction()
  if (!status) return <Text role="status" variant="body-md">Checking pairing…</Text>
  if (status === 'failed') return <SettingsError error="Couldn’t check pairing. Reopen Mobile to try again." />
  const { state, revision } = status
  const [title, detail] = copy[state]
  const paired = state === 'home' || state === 'session'
  const setup = state === 'off' || state === 'pairing'
  const act = (action: MobileAction) => () => void run(() => bridge.mobile.act(action, revision))

  return (
    <>
      <div className={styles.card}>
        <div className={styles.devices} data-paired={paired || undefined} aria-hidden="true">
          <Laptop size={32} strokeWidth={1.6} /><span /><Smartphone size={24} strokeWidth={1.7} />
        </div>
        <div className={styles.status} role="status">
          <Text as="h3" variant="body-emphasis-md">{title}</Text>
          <Text variant="body-sm" tone="secondary">{detail}</Text>
        </div>
        {state === 'off' && <Button hierarchy="primary" startIcon={<QrCode />} disabled={busy} onClick={act('pair')}>Pair iPhone</Button>}
        {(state === 'offline' || status.retrying) && <Button hierarchy="primary" startIcon={<RefreshCw />} disabled={busy} onClick={act('reconnect')}>Reconnect</Button>}
        {(state === 'pairing' || state === 'restoring') && (
          <Button disabled={busy} onClick={act('cancel')}>{state === 'pairing' ? 'Cancel pairing' : 'Cancel connection'}</Button>
        )}
        {(paired || state === 'offline') && <Button disabled={busy} onClick={act('revoke')}>Revoke access</Button>}
      </div>
      {state === 'home' && (
        <div className={styles.card}>
          <div className={styles.status}>
            <Text as="h3" variant="body-emphasis-md">Session controls</Text>
            <Text variant="body-sm" tone="secondary">Manage tasks, review shifts and run agents. Pin cards, search conversations, preview changes, get status updates, change model and effort, queue messages with attachments, steer or stop work and answer requests.</Text>
          </div>
          {status.interactive && status.workEnabled === false && (
            <Button hierarchy="primary" disabled={busy} onClick={act('enableControls')}>Enable Work</Button>
          )}
          <Button disabled={busy} onClick={act(status.interactive ? 'disableControls' : 'enableControls')}>
            {status.interactive ? 'Disable controls' : 'Enable controls'}
          </Button>
        </div>
      )}
      {error && <SettingsError error={error} />}
      {setup && (
        <ol className={styles.steps}>
          <li><Text variant="body-md">On this Mac, review access and choose <b>Show QR code</b>.</Text></li>
          <li><Text variant="body-md">Open Orbit on your iPhone and tap <b>Scan QR code</b>.</Text></li>
          <li><Text variant="body-md">Enter the six digits from your iPhone on this Mac and choose <b>Allow access</b>.</Text></li>
        </ol>
      )}
      {state !== 'unavailable' && (
        <div className={styles.note}>
          <LockKeyhole size={15} aria-hidden="true" />
          <Text variant="body-sm" tone="secondary">Your connection is encrypted. Keep Orbit open and this Mac awake for mobile access.</Text>
        </div>
      )}
    </>
  )
}
