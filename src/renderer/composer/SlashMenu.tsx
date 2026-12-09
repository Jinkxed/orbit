import { DropdownMenu, DropdownMenuFooter, DropdownMenuList, MenuOption, Text, VStack } from '@orbit/design-system'
import { useEffect } from 'react'
import { FILE_LIST_MAX } from '../../shared/files'
import { folderName } from '../board/folders'
import styles from './SlashMenu.module.css'
import type { SlashMenuState } from './useSlashMenu'

/**
 * The `/` and `@` menu's rows over a composer's box, from useSlashMenu: each `/name` with its description on one line
 * and where it comes from, or each `@file` with the folder it is in. A press in it keeps focus in the box; a click
 * completes the row. Render it inside the box's positioned surface: it opens above it (the composers sit at the
 * window's bottom), as wide as it.
 */
export function SlashMenu({ menu }: { menu: SlashMenuState }) {
  const at = menu.rows.findIndex((r) => r.name === menu.activeName)
  const activeId = at >= 0 ? menu.optionId(at) : null
  // The active row stays in view as the arrow keys move it.
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  if (!menu.open) return null
  const files = menu.kind === '@'
  return (
    <DropdownMenu placement="above" className={styles.menu} onMouseDown={(e) => e.preventDefault()}>
      <DropdownMenuList id={menu.listId} role="listbox" aria-label={files ? 'Files' : 'Commands'} hidden={menu.rows.length === 0}>
        {menu.rows.map((r, i) => (
          <MenuOption
            key={r.name}
            id={menu.optionId(i)}
            label={r.label}
            description={r.description}
            count={r.count}
            // The active row is the selected option, as the box's active descendant.
            active={i === at}
            selected={i === at}
            onMouseMove={() => r.name !== menu.activeName && menu.setActive(r.name)}
            onClick={() => menu.onPick(r.name)}
          />
        ))}
      </DropdownMenuList>
      {(menu.error || menu.truncated || menu.gone.length > 0 || menu.unreadable.length > 0) && (
        <DropdownMenuFooter>
          {menu.error ? (
            <Text variant="body-sm" tone="system-destructive" role="alert">
              {`${files ? 'Files' : 'Commands'} did not load: ${menu.error}`}
            </Text>
          ) : (
            <VStack gap="gap-xs">
              {menu.truncated && (
                <Text variant="body-sm" tone="secondary">
                  {`${menu.rows.length ? 'Matches' : 'No matches'} from the first ${FILE_LIST_MAX.toLocaleString('en-US')} files`}
                </Text>
              )}
              {menu.gone.map((folder) => (
                <Text key={folder} variant="body-sm" tone="secondary" title={folder}>
                  {`${folderName(folder)} is gone: its files are not listed`}
                </Text>
              ))}
              {menu.unreadable.map((folder) => (
                <Text key={folder} variant="body-sm" tone="secondary" title={folder}>
                  {`${folderName(folder)} could not be read: its files are not listed`}
                </Text>
              ))}
            </VStack>
          )}
        </DropdownMenuFooter>
      )}
    </DropdownMenu>
  )
}
