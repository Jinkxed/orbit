import { Button, DropdownMenu, DropdownMenuList, HoverTooltip, InputControlItem, Text, useDropdown } from '@orbit/design-system'
import { Palette } from 'lucide-react'
import { memo, useId } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useAppearanceChoices } from './useAppearanceChoices'
import { SettingsError } from './settings/HousekeepingPicker'
import dialog from './dialog.module.css'
import styles from './AppearanceButton.module.css'

type Props = { settings: OrbitBridge['settings'] }

/** A shortcut in both navigation layouts. Mount the lists only while the palette is open. */
export const AppearanceButton = memo(function AppearanceButton({ settings }: Props) {
  const menu = useDropdown()
  const id = useId()
  return (
    <div ref={menu.rootRef} className={dialog.menuRoot} onKeyDown={menu.open ? menu.onMenuKeyDown : undefined}>
      <HoverTooltip content="Appearance" focusable={false}>
        <Button ref={menu.triggerRef} size="sm" hierarchy="ghost" iconOnly startIcon={<Palette />}
          aria-label="Appearance" aria-expanded={menu.open} aria-controls={menu.open ? id : undefined}
          onClick={() => menu.setOpen(!menu.open)} />
      </HoverTooltip>
      {menu.open && (
        <DropdownMenu id={id} role="group" aria-label="Quick appearance" className={styles.panel}>
          <DropdownMenuList>
            <QuickAppearance settings={settings} />
          </DropdownMenuList>
        </DropdownMenu>
      )}
    </div>
  )
})

function QuickAppearance({ settings }: Props) {
  const { levels, timestamps, pick, error } = useAppearanceChoices(settings)
  return (
    <div className={styles.choices}>
      <Text variant="body-emphasis-md">Appearance</Text>
      {levels.filter(({ level }) => level !== 'icon').map(({ level, label, listed, chosen, shown }) => (
        <label className={styles.row} key={level}>
          <Text variant="body-sm" tone="secondary" as="span">{label}</Text>
          <select value={chosen ?? shown} onChange={event => pick(level, event.target.value)}>
            {/* Show the fallback while leaving it selectable to replace a hidden or removed theme. */}
            {chosen && chosen !== shown && <option value={chosen} hidden disabled>{listed.find(t => t.id === shown)?.label}</option>}
            {listed.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
      ))}
      {timestamps && <InputControlItem {...timestamps} />}
      {error && <SettingsError error={error} />}
    </div>
  )
}
