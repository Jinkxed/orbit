import { useCallback } from 'react'
import { errorMessage } from '../../shared/errors'
import type { OrbitNotification } from '../../shared/notifications'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from './useBridgeRead'

const isNotifications = (e: ChangeEvent) => e.kind === 'notifications'

export interface NotificationsRead {
  list: OrbitNotification[]
  /** Why the newest read failed, or null; a failed read shows no list rather than an empty one that looks like none. */
  error: string | null
}

const NONE: NotificationsRead = { list: [], error: null }

/** Orbit's notifications, newest first, read again on each 'notifications' change (useBridgeRead: only the newest read lands). */
export function useNotifications(bridge: Pick<OrbitBridge, 'notifications' | 'onChange'>): NotificationsRead {
  const read = useCallback(
    () =>
      bridge.notifications.list().then(
        (list): NotificationsRead => ({ list, error: null }),
        (err: unknown): NotificationsRead => ({ list: [], error: errorMessage(err) }),
      ),
    [bridge],
  )
  return useBridgeRead(bridge.onChange, read, isNotifications) ?? NONE
}
