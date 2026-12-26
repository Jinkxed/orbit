import { Button, DropdownMenu, DropdownMenuFooter, DropdownMenuList, HStack, Tag, Text, useDropdown } from '@orbit/design-system'
import { Bell } from 'lucide-react'
import { memo, useCallback, useEffect, useId } from 'react'
import { addDays, dayLabel, todayLocal } from '../shared/dates'
import { UNTITLED_SESSION } from '../shared/runs'
import { formatAgo, formatWhen } from '../shared/status'
import { noticeTone, type OrbitNotification, type PluginUpdateNotification, type ReleaseNotification, type SendingNotification, type SessionNotification, shownThrough, type UpdateNotification } from '../shared/notifications'
import type { OrbitBridge } from '../shared/types'
import type { AgentNotice } from './agents/overview'
import { ReleaseNoteLines } from './ReleaseNoteLines'
import { useAttended } from './state/attended'
import { useAction } from './state/useAction'
import { useNotifications } from './state/useNotifications'
import { useNow } from './state/useNow'
import dialogStyles from './dialog.module.css'
import styles from './NotificationBell.module.css'

/** How often a notification's "5m ago" moves on. */
const AGO_TICK_MS = 60_000

type SettingsNotice = SendingNotification | PluginUpdateNotification

/** When a notification was sent: "5m ago" through Yesterday, then its day, with the year when not this one's. */
function sentLabel(at: string, now: number): string {
  const day = todayLocal(Date.parse(at))
  const today = todayLocal(now)
  return day >= addDays(today, -1) ? formatAgo(at, now) : dayLabel(day, today)
}

/**
 * The bell in the navigation, between the update arrow and the gear: always there, with a dot in the theme's accent
 * while anything is unread. A click opens Orbit's notifications under it (above it at the rail's foot), newest first, each
 * tinted by its tone (noticeTone) so what waits on Chad stands apart from news: a downloaded update, which a click
 * restarts into (`onInstallUpdate`); a release's title, date and notes; a session's notification (SessionRow), led by
 * the session it is from; a setting that started sending session content or an available plugin update. A session's notification is a
 * button that opens that session, closing the list once it has opened (a failure stays in the list, saying why); a
 * sending or plugin update notice opens its Settings page (`onSettings`). While it is open, anything unread in it is marked read (also what
 * arrives after it opened) while the window is in front. All release notes, at the foot, opens Settings at Release
 * notes. Not a modal: Escape closes it, and only while it is open does it take the key.
 */
export const NotificationBell = memo(function NotificationBell({
  bridge,
  agents,
  onAgent,
  onAllReleaseNotes,
  onSettings,
  onSessionOpened,
  onInstallUpdate,
}: {
  bridge: Pick<OrbitBridge, 'notifications' | 'onChange' | 'openLink'>
  agents?: AgentNotice[]
  onAgent?(key: string): void
  onAllReleaseNotes(): void
  /** Opens the Settings page for a sending notice or a plugin update. */
  onSettings(section: SettingsNotice['section']): void
  /** After a session's notification opened its session: whatever covers the session (Settings) goes. */
  onSessionOpened(): void
  /** Restarts into the downloaded update (as the update arrow does), saying any failure on the shell's error line. */
  onInstallUpdate(): Promise<void>
}) {
  const { list, error: readError } = useNotifications(bridge)
  const menu = useDropdown()
  const { run, error } = useAction()
  const attended = useAttended()
  const panelId = useId()
  const hasAgents = !!agents?.length && !!onAgent
  const unread = list.filter((n) => !n.read).length
  // What it lists: marking read stops there, so what arrived since stays unread.
  const { sessions, update } = shownThrough(list)

  // On the unread count and what it lists, not the click: a list that answers after the bell opened is marked read
  // too, but only while the window is in front, so one that arrives while the open list is out of sight stays unread
  // until Chad comes back. A failed mark shows in the list and is not retried until either changes.
  useEffect(() => {
    if (menu.open && attended && unread > 0) void run(() => bridge.notifications.markAllRead({ sessions, update }))
  }, [menu.open, attended, unread, sessions, update, run, bridge])
  const { close } = menu
  const opened = useCallback(() => {
    close()
    onSessionOpened()
  }, [close, onSessionOpened])
  const openSettings = useCallback(
    (section: SettingsNotice['section']) => {
      close()
      onSettings(section)
    },
    [close, onSettings],
  )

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
          <DropdownMenuList className={styles.list}>
            {hasAgents && <>
              <Text variant="body-emphasis-sm" className={styles.agentHeading}>Agents that need you</Text>
              <ul className={styles.items} aria-label="Agents needing you">
                {agents.map(agent => (
                  <li key={agent.key}>
                    <button type="button" className={`${styles.item} ${styles.open}`} data-tone="needs-you"
                      onClick={() => { close(); onAgent(agent.key) }}>
                      <Head title={agent.name} when={agent.asOf
                        ? `${agent.reason} · as of ${formatWhen(agent.asOf, Date.now())}` : agent.reason} />
                    </button>
                  </li>
                ))}
              </ul>
            </>}
            {readError ? (
              <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.empty}>
                {`Could not read notifications: ${readError}`}
              </Text>
            ) : list.length === 0 ? !hasAgents && (
              <Text variant="body-sm" tone="tertiary" className={styles.empty}>
                No notifications
              </Text>
            ) : (
              <Rows list={list} bridge={bridge} onOpened={opened} onSettings={openSettings} onInstallUpdate={onInstallUpdate} />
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

/** A notification's first line: its title, and when on the right. */
function Head({ title, when }: { title: string; when: string }) {
  return (
    <span className={styles.head}>
      <Text variant="body-emphasis-sm" as="span" className={styles.title}>
        {title}
      </Text>
      <Text variant="body-xs" tone="tertiary" as="span" className={styles.date}>
        {when}
      </Text>
    </span>
  )
}

// One clock for the whole list, running only while the bell is open.
function Rows({
  list,
  bridge,
  onOpened,
  onSettings,
  onInstallUpdate,
}: {
  list: OrbitNotification[]
  bridge: Pick<OrbitBridge, 'openLink'>
  onOpened(): void
  onSettings(section: SettingsNotice['section']): void
  onInstallUpdate(): Promise<void>
}) {
  const now = useNow(AGO_TICK_MS)
  return (
    <ul className={styles.items}>
      {list.map((n) => {
        const when = n.kind !== 'release' || n.at ? sentLabel(n.at!, now) : dayLabel(n.date, todayLocal(now))
        if (n.kind === 'release') return <ReleaseRow key={n.id} n={n} when={when} />
        if (n.kind === 'update') return <UpdateRow key={n.id} n={n} when={when} onInstall={onInstallUpdate} />
        if (n.kind === 'sending' || n.kind === 'plugin-update') return <SettingsRow key={n.id} n={n} when={when} onSettings={onSettings} />
        return <SessionRow key={n.id} n={n} when={when} bridge={bridge} onOpened={onOpened} />
      })}
    </ul>
  )
}

/** A downloaded update: a button that restarts into it, held from the click until the install answers. */
function UpdateRow({ n, when, onInstall }: { n: UpdateNotification; when: string; onInstall(): Promise<void> }) {
  const restart = useAction()
  return (
    <li>
      <button type="button" className={`${styles.item} ${styles.open}`} data-tone={noticeTone(n)} disabled={restart.busy} onClick={() => void restart.run(onInstall)}>
        <Head title={n.title} when={when} />
        <Text variant="body-sm" tone="secondary" as="span">
          {restart.busy ? 'Restarting…' : 'Restart to update'}
        </Text>
      </button>
    </li>
  )
}

/** A notice whose button opens its Settings page. */
function SettingsRow({ n, when, onSettings }: { n: SettingsNotice; when: string; onSettings(section: SettingsNotice['section']): void }) {
  return (
    <li>
      <button type="button" className={`${styles.item} ${styles.open}`} data-tone={noticeTone(n)} onClick={() => onSettings(n.section)}>
        <Head title={n.title} when={when} />
        <Text variant="body-sm" tone="secondary" as="span">
          {n.kind === 'sending' ? n.body : 'Review update in Settings'}
        </Text>
      </button>
    </li>
  )
}

/** A release: its title, date and notes. */
function ReleaseRow({ n, when }: { n: ReleaseNotification; when: string }) {
  return (
    <li className={styles.item}>
      <Head title={n.title} when={when} />
      <ReleaseNoteLines notes={n.notes} />
    </li>
  )
}

/**
 * A session's notification, led by the session it is from (what Chad looks for; UNTITLED_SESSION when it had no title
 * yet) and how long ago it was sent. Under them, one entering Needs you shows its title (Needs you) and why, when known,
 * as labels; one the session sent shows its title and what it said. The whole row is a button that opens the session,
 * then `onOpened` (the list closes); a failure stays under it, saying why.
 */
function SessionRow({ n, when, bridge, onOpened }: { n: SessionNotification; when: string; bridge: Pick<OrbitBridge, 'openLink'>; onOpened(): void }) {
  const opening = useAction()
  return (
    <li>
      <button
        type="button"
        className={`${styles.item} ${styles.open}`}
        data-tone={noticeTone(n)}
        onClick={() => void opening.run(() => bridge.openLink(n.link, null)).then((opened) => opened && onOpened())}
      >
        <Head title={n.session.trim() || UNTITLED_SESSION} when={when} />
        {n.needsYou ? (
          <HStack as="span" gap="gap-sm" wrap>
            <Tag color="warning">{n.title}</Tag>
            {n.body && <Tag color="outline">{n.body}</Tag>}
          </HStack>
        ) : (
          <Text variant="body-sm" tone="secondary" as="span">
            {n.body ? `${n.title} · ${n.body}` : n.title}
          </Text>
        )}
      </button>
      {opening.error && (
        <Text variant="body-sm" tone="system-destructive" role="alert" className={styles.empty}>
          {`Could not open the session: ${opening.error}`}
        </Text>
      )}
    </li>
  )
}
