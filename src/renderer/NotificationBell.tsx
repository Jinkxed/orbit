import { Button, DropdownMenu, DropdownMenuFooter, DropdownMenuList, Text, useDropdown } from '@orbit/design-system'
import { Bell } from 'lucide-react'
import { memo, useEffect, useId } from 'react'
import { dayLabel } from '../shared/dates'
import type { OrbitBridge } from '../shared/types'
import { ReleaseNoteLines } from './ReleaseNoteLines'
import { useAction } from './state/useAction'
import { useNotifications } from './state/useNotifications'
import { useToday } from './state/useToday'
import dialogStyles from './dialog.module.css'
import styles from './NotificationBell.module.css'

/**
 * The bell in the navigation, between the update arrow and the gear: always there, with a dot in the theme's accent
 * while anything is unread. A click opens Orbit's notifications under it (above it at the rail's foot), newest first:
 * each one's title, date and, for a release, its notes. While it is open, anything unread in it is marked read (also
 * what arrives after it opened). All release notes, at the foot, opens Settings at Release notes. Not a modal: Escape
 * closes it, and only while it is open does it take the key.
 */
export const NotificationBell = memo(function NotificationBell({
  bridge,
  onAllReleaseNotes,
}: {
  bridge: Pick<OrbitBridge, 'notifications' | 'onChange'>
  onAllReleaseNotes(): void
}) {
  const { list, error: readError } = useNotifications(bridge)
  const menu = useDropdown()
  const { run, error } = useAction()
  const today = useToday()
  const panelId = useId()
  const unread = list.filter((n) => !n.read).length

  // On the unread count, not the click: a list that answers after the bell opened is marked read too. A failed mark
  // shows in the list and is not retried until the count changes.
  useEffect(() => {
    if (menu.open && unread > 0) void run(() => bridge.notifications.markAllRead())
  }, [menu.open, unread, run, bridge])

  return (
    <div ref={menu.rootRef} className={dialogStyles.menuRoot} onKeyDown={menu.open ? menu.onMenuKeyDown : undefined}>
      <Button
        ref={menu.triggerRef}
        hierarchy="ghost"
        size="sm"
        iconOnly
        startIcon={<Bell />}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-expanded={menu.open}
        aria-controls={menu.open ? panelId : undefined}
        onClick={() => menu.setOpen(!menu.open)}
      />
      {unread > 0 && <span className={styles.dot} data-unread-dot aria-hidden />}
      {menu.open && (
        <DropdownMenu id={panelId} className={styles.panel} role="group" aria-label="Notifications">
          <DropdownMenuList>
            {readError ? (
              <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.empty}>
                {`Could not read notifications: ${readError}`}
              </Text>
            ) : list.length === 0 ? (
              <Text variant="body-sm" tone="tertiary" className={styles.empty}>
                No notifications
              </Text>
            ) : (
              <ul className={styles.items}>
                {list.map((n) => (
                  <li key={n.id} className={styles.item}>
                    <div className={styles.head}>
                      <Text variant="body-emphasis-sm" as="span">
                        {n.title}
                      </Text>
                      <Text variant="body-xs" tone="tertiary" as="span" className={styles.date}>
                        {dayLabel(n.date, today)}
                      </Text>
                    </div>
                    <ReleaseNoteLines notes={n.notes} />
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.empty}>
                {`Could not mark them read: ${error}`}
              </Text>
            )}
          </DropdownMenuList>
          <DropdownMenuFooter>
            <Button
              hierarchy="link"
              size="xs"
              onClick={() => {
                menu.close()
                onAllReleaseNotes()
              }}
            >
              All release notes
            </Button>
          </DropdownMenuFooter>
        </DropdownMenu>
      )}
    </div>
  )
})
