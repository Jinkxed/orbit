import { useEffect, useState } from 'react'
import { DropdownSelect, Text } from '@orbit/design-system'
import { APPROVAL_HOOK_KEYS, type ApprovalHookInfo, approvalHookOn, type HookProvider } from '../../shared/approvalHook'
import { ON_OFF_OPTIONS } from '../../shared/onOff'
import type { OrbitBridge } from '../../shared/types'
import { PROVIDER_LABEL } from '../composer/send'
import styles from './Settings.module.css'
import { SettingsError } from './HousekeepingPicker'
import { readFailed, saveFailed } from '../state/useSettingsChoice'

/** The quiet line under the toggle: where the hook is, that it is off, or that Claude's settings could not be read. */
function statusText({ state, path }: ApprovalHookInfo): string {
  if (state === 'installed') return `Installed in ${path}`
  if (state === 'needs_trust') return `Installed in ${path}. Approve it once in Codex Settings > Hooks`
  if (state === 'unreadable') return `Could not read ${path}`
  return 'Off'
}

/**
 * An approval prompts row: whether Orbit's hooks in a provider's user settings bring that provider's tool approvals
 * into Orbit (Needs you, and the box in the thread view). Claude's by default, or `provider`'s. On by
 * default. A pick is shown at once and applied through main, which answers with the hook as it now is; a failed pick
 * shows the choice as it still is, with why. No status line when this launch does not manage the hook.
 */
export function ApprovalHookSettings({
  settings,
  approvalHook,
  provider = 'claude',
  onSaving,
}: {
  settings: OrbitBridge['settings']
  approvalHook: OrbitBridge['approvalHook']
  provider?: HookProvider
  onSaving?(saving: boolean): void
}) {
  const label = `${PROVIDER_LABEL[provider]} approvals in Orbit`
  const settingKey = APPROVAL_HOOK_KEYS[provider]
  const [busy, setBusy] = useState(false)
  const [value, setValue] = useState<string | null>(null)
  const [info, setInfo] = useState<ApprovalHookInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    settings.get(settingKey).then(
      (stored) => live && setValue(approvalHookOn(stored) ? 'on' : 'off'),
      (err: unknown) => {
        if (!live) return
        // The toggle only shows once the stored choice is known; on a failed read it shows the default to pick from.
        setValue(approvalHookOn(null) ? 'on' : 'off')
        setError(readFailed(err))
      },
    )
    void approvalHook.status(provider).then((next) => live && setInfo(next), () => live && setInfo(null))
    return () => {
      live = false
    }
  }, [settings, approvalHook, settingKey, provider])

  const pick = (next: string) => {
    const previous = value
    setBusy(true)
    onSaving?.(true)
    setValue(next)
    setError(null)
    approvalHook.set(provider, next === 'on').then(setInfo, (err: unknown) => {
      setValue(previous)
      setError(saveFailed(err))
    }).finally(() => {
      setBusy(false)
      onSaving?.(false)
    })
  }

  return (
    <>
      <div className={styles.row}>
        <Text variant="body-emphasis-sm">
          {label}
        </Text>
        {value !== null && (
          <DropdownSelect disabled={busy} name={label} options={ON_OFF_OPTIONS} value={value} onValueChange={pick} hierarchy="secondary" />
        )}
      </div>
      {info && (
        <Text variant="body-sm" tone="tertiary" role="status">
          {statusText(info)}
        </Text>
      )}
      {error && <SettingsError error={error} />}
    </>
  )
}
