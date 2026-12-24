import { Button, DropdownMenu, DropdownMenuList, HoverTooltip, Text, ToggleGroup, useDropdown } from '@orbit/design-system'
import { ChevronDown, List, MessageSquare, Palette, Terminal } from 'lucide-react'
import { memo, useId } from 'react'
import type { OrbitBridge } from '../shared/types'
import { useAppearanceChoices } from './useAppearanceChoices'
import { SettingsError } from './HousekeepingPicker'
import { useTheme } from './theme/core'
import { useThemeWrite } from './theme/core/appearance'
import { conversationStyles } from './theme/conversation'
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

const icons = { chat: MessageSquare, shell: Terminal, trace: List }
const options = conversationStyles.map(({ id, label }) => {
  const Icon = icons[id]
  return { value: id, label, icon: <Icon /> }
})

function QuickAppearance({ settings }: Props) {
  const { levels, pick, error } = useAppearanceChoices(settings)
  return (
    <div className={styles.choices}>
      <Text variant="body-emphasis-md">Appearance</Text>
      {levels.map(({ level, label, listed, chosen, shown }) => level === 'conversation' ? (
        <div key={level} className={styles.conversation}>
          <Text variant="body-sm" tone="secondary">{label}</Text>
          <ToggleGroup aria-label={label} items={options} value={shown} onValueChange={id => pick(level, id)} />
        </div>
      ) : (
        <label className={styles.row} key={level}>
          <Text variant="body-sm" tone="secondary" as="span">{label}</Text>
          <select value={chosen ?? shown} onChange={event => pick(level, event.target.value)}>
            {/* Show the fallback while leaving it selectable to replace a hidden or removed theme. */}
            {chosen && chosen !== shown && <option value={chosen} hidden disabled>{listed.find(t => t.id === shown)?.label}</option>}
            {listed.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
      ))}
      {error && <SettingsError error={error} />}
    </div>
  )
}

/** A native select can open outside the thread toolbar's scroll clip. The choice is shared with Appearance. */
export const ConversationPicker = memo(function ConversationPicker({ settings }: Props) {
  const theme = useTheme('conversation')
  const { pick, pending, error } = useThemeWrite(settings)
  const selected = pending.conversation?.id ?? theme?.id
  const current = conversationStyles.find(t => t.id === selected) ?? conversationStyles[0]
  const Icon = icons[current.id]
  return (
    <>
      <label className={styles.inline} title="Conversation style for all sessions">
        <Icon size={14} aria-hidden />
        {current.label}
        <ChevronDown size={12} aria-hidden />
        <select aria-label="Conversation style" value={current.id} onChange={event => pick('conversation', event.target.value)}>
          {conversationStyles.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
      </label>
      {error && <SettingsError error={error} />}
    </>
  )
})
