import { useEffect, useState } from 'react'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'

/**
 * A value main holds, read at once and again on every change event `rereads` picks out, and every `intervalMs` when
 * given (paused while the window is hidden, with one read as it shows again). Null until the first read answers. Only
 * the newest read lands, so a slow read never replaces a newer one; a read that fails keeps what showed, and a read that
 * answers what shows already (`same`) changes nothing. `read` and `rereads` should be stable: each new one reads again.
 */
export function useBridgeRead<T>(
  onChange: OrbitBridge['onChange'],
  read: () => Promise<T>,
  rereads: (e: ChangeEvent) => boolean,
  { intervalMs, same }: { intervalMs?: number; same?: (a: T, b: T) => boolean } = {},
): T | null {
  const [value, setValue] = useState<T | null>(null)
  useEffect(() => {
    let live = true
    let latest = 0
    const reread = () => {
      const seq = ++latest
      read().then(
        (next) => live && seq === latest && setValue((prev) => (prev !== null && same?.(prev, next) ? prev : next)),
        () => {},
      )
    }
    // Subscribed first, so a change while the first read is on its way is read too.
    const off = onChange((e) => {
      if (rereads(e)) reread()
    })
    let timer: ReturnType<typeof setInterval> | undefined
    const tick = () => {
      clearInterval(timer)
      timer = intervalMs === undefined || document.hidden ? undefined : setInterval(reread, intervalMs)
    }
    const onVisibility = () => {
      if (!document.hidden) reread()
      tick()
    }
    if (intervalMs !== undefined) document.addEventListener('visibilitychange', onVisibility)
    tick()
    reread()
    return () => {
      live = false
      off()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [onChange, read, rereads, intervalMs, same])
  return value
}
