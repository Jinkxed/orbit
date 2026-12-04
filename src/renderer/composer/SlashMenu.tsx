import { DropdownMenu, DropdownMenuFooter, DropdownMenuList, MenuOption, Text } from '@orbit/design-system'
import { useEffect } from 'react'
import { SOURCE_LABEL } from '../../shared/commands'
import styles from './SlashMenu.module.css'
import type { SlashMenuState } from './useSlashMenu'

/**
 * The `/` menu's rows over a composer's box, from useSlashMenu: each `/name`, its description on one line, and where
 * it comes from. A press in it keeps focus in the box; a click completes the row. Render it inside the box's
 * positioned surface: it opens above it (the composers sit at the window's bottom), as wide as it.
 */
export function SlashMenu({ menu }: { menu: SlashMenuState }) {
  const at = menu.items.findIndex((c) => c.name === menu.activeName)
  const activeId = at >= 0 ? menu.optionId(at) : null
  // The active row stays in view as the arrow keys move it.
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  if (!menu.open) return null
  return (
    <DropdownMenu placement="above" className={styles.menu} onMouseDown={(e) => e.preventDefault()}>
      <DropdownMenuList id={menu.listId} role="listbox" aria-label="Commands" hidden={menu.items.length === 0}>
        {menu.items.map((c, i) => (
          <MenuOption
            key={c.name}
            id={menu.optionId(i)}
            label={`/${c.name}`}
            description={c.description || undefined}
            count={SOURCE_LABEL[c.source]}
            // The active row is the selected option, as the box's active descendant.
            active={i === at}
            selected={i === at}
            onMouseMove={() => c.name !== menu.activeName && menu.setActive(c.name)}
            onClick={() => menu.onPick(c.name)}
          />
        ))}
      </DropdownMenuList>
      {menu.error && (
        <DropdownMenuFooter>
          <Text variant="body-sm" tone="system-destructive" role="alert">
            {`Commands did not load: ${menu.error}`}
          </Text>
        </DropdownMenuFooter>
      )}
    </DropdownMenu>
  )
}
