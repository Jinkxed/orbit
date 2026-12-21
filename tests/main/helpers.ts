import type { DatabaseSync } from 'node:sqlite'
import type { MenuItemConstructorOptions } from 'electron'
import type { UserMessage } from '../../src/shared/attachments'
import { commandCall, type SlashCommand } from '../../src/shared/commands'

/** A message with text and no images, as main carries one. */
export const msg = (text: string): UserMessage => ({ text, images: [] })

/** Chad's typed message as main marks it where it enters (the IPC handlers): with the command it calls among `listed`, else text. */
export const typed = (text: string, listed: readonly SlashCommand[]): UserMessage => {
  const command = commandCall(text, listed)
  return command ? { ...msg(text), command } : msg(text)
}

/** Renders a native menu template as concise labels (`---` for separators, `!Label` when disabled). */
export const menuShape = (items: readonly MenuItemConstructorOptions[]): string[] =>
  items.map((item) => (item.type === 'separator' ? '---' : `${item.enabled === false ? '!' : ''}${item.label}`))

/** Finds a menu item by label or throws listing the template's labels. */
export const menuItem = (items: readonly MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions => {
  const found = items.find((item) => item.label === label)
  if (!found) throw new Error(`missing menu item: ${label} in ${menuShape(items).join(', ')}`)
  return found
}

/** Invokes the click handler of the menu item matching `label`. */
export const clickMenuItem = (items: readonly MenuItemConstructorOptions[], label: string): void => {
  ;(menuItem(items, label).click as (() => void) | undefined)?.()
}

/**
 * A settings row under a key Orbit no longer names (an older version's), as a database from then holds it: written
 * around setSetting, which takes only the keys Orbit knows.
 */
export const writeStaleSetting = (db: DatabaseSync, key: string, value: string): void => {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
}
