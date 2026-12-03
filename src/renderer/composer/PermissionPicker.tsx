import { Dropdown, useDropdown } from '@orbit/design-system'
import { ShieldCheck, ShieldOff } from 'lucide-react'
import { PERMISSION_PROFILES } from '../../shared/types'
import type { PermissionProfile } from '../../shared/types'
import dialogStyles from '../dialog.module.css'
import { MenuList } from '../MenuList'
import styles from './SessionComposer.module.css'

/** Auto: Claude's auto mode, Codex asking with auto review (the goal runs' default). Full access: no approvals. */
export const PERMISSION_LABEL: Record<PermissionProfile, string> = { auto: 'Auto', full: 'Full access' }

/**
 * What a new session may do without asking. Not the design system's DropdownSelect: that trigger takes no icon (the
 * shield shows which profile is on), and its list opens under the button, off screen in a composer pinned to the
 * window's bottom.
 */
export function PermissionPicker({
  value,
  disabled,
  onChange,
}: {
  value: PermissionProfile
  disabled?: boolean
  onChange(profile: PermissionProfile): void
}) {
  const { open, setOpen, close, rootRef, triggerRef } = useDropdown()
  const shown = PERMISSION_LABEL[value]
  return (
    <div ref={rootRef} className={dialogStyles.menuRoot}>
      <Dropdown
        ref={triggerRef}
        hierarchy="ghost"
        size="sm"
        icon={value === 'full' ? <ShieldOff /> : <ShieldCheck />}
        label={shown}
        aria-label={`Permissions: ${shown}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <MenuList
          label="Permissions"
          items={PERMISSION_PROFILES.map((p) => ({ label: PERMISSION_LABEL[p], onSelect: () => onChange(p) }))}
          onClose={close}
          className={styles.menu}
        />
      )}
    </div>
  )
}
