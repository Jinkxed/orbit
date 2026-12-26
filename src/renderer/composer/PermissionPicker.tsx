import { ShieldCheck, ShieldOff } from 'lucide-react'
import { Text } from '@orbit/design-system'
import { PERMISSION_PROFILES } from '../../shared/types'
import type { PermissionProfile, Provider } from '../../shared/types'
import { RunMenu, SettingLabel } from './RunSettings'

export const PERMISSION_LABEL: Record<PermissionProfile, string> = { auto: 'Auto', full: 'Full access' }

const shields = { auto: <ShieldCheck />, full: <ShieldOff /> }

export function PermissionPicker({
  value,
  provider,
  disabled,
  onChange,
}: {
  value: PermissionProfile
  provider?: Provider
  disabled?: boolean
  onChange(profile: PermissionProfile): void
}) {
  if (provider === 'copilot') return <Text variant="body-sm" tone="tertiary" as="span">Manual approvals</Text>
  return (
    <RunMenu
      name="Permissions"
      shown={PERMISSION_LABEL[value]}
      description={provider === 'codex' && value === 'auto' ? 'Codex uses a workspace sandbox and reviews requests automatically. You may still be asked to decide.' : undefined}
      icon={shields[value]}
      disabled={disabled}
      items={PERMISSION_PROFILES.map((p) => ({
        label: PERMISSION_LABEL[p],
        content: <SettingLabel icon={shields[p]}>{PERMISSION_LABEL[p]}</SettingLabel>,
        selected: p === value,
        onSelect: () => onChange(p),
      }))}
    />
  )
}
