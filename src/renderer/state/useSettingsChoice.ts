import { useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { OrbitBridge } from '../../shared/types'
import type { WindowSettingKey } from '../../shared/settingKeys'

type Settings = OrbitBridge['settings']

/** The line a settings control shows when its stored choice could not be read. */
export const readFailed = (err: unknown) => `Could not read: ${errorMessage(err)}`
/** The line a settings control shows when its last pick could not be saved. */
export const saveFailed = (err: unknown) => `Not saved: ${errorMessage(err)}`

/**
 * A settings control's choice: `initial` until `read` (a stable function) has read the stored settings on mount,
 * unless Chad picked first, then each pick is shown at once and its keys written. `ready` turns true once that read
 * settles, `loaded` only once it has read them (never after a failed read). A failed read keeps `initial` and says it
 * could not read; a failed write puts back what was shown before,
 * then what the store holds, and says it was not saved. `error` is that line, shown as is, until the next pick.
 * `saving` is true while any pick's write is in flight, also reported to onSaving when supplied.
 */
export function useSettingsChoice<T>(
  settings: Settings,
  initial: T,
  read: (settings: Settings) => Promise<T>,
  onSaving?: (saving: boolean) => void,
) {
  const [value, setValue] = useState(initial)
  const [ready, setReady] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [writing, setWriting] = useState(0)
  const saving = writing > 0
  useEffect(() => onSaving?.(saving), [onSaving, saving])
  // Picks so far. A pick made before the stored settings arrive wins (the read saw the store before its write), and
  // a re-read after a failed write applies only while no newer pick has followed it.
  const picks = useRef(0)
  useEffect(() => {
    let live = true
    read(settings).then(
      (stored) => {
        if (!live) return
        if (picks.current === 0) setValue(stored)
        setLoaded(true)
        setReady(true)
      },
      (err: unknown) => {
        if (!live) return
        if (picks.current === 0) setError(readFailed(err))
        setReady(true)
      },
    )
    return () => {
      live = false
    }
  }, [settings, read])

  const write = (next: T, writes: [key: WindowSettingKey, value: string][]) => {
    const previous = value
    const pick = ++picks.current
    setValue(next)
    setError(null)
    setWriting((n) => n + 1)
    void Promise.allSettled(writes.map(async ([key, v]) => settings.set(key, v))).then((results) => {
      const failed = results.find((result) => result.status === 'rejected')
      if (!failed) return
      // A newer pick has already replaced this one on screen; only the latest pick is put back or reported.
      if (picks.current !== pick) return
      setError(saveFailed(failed.reason))
      setValue(previous)
      // Then show what the store really holds: what was shown before may predate the stored read. If this read fails
      // too, the pick's own error is already showing.
      void read(settings).then(
        (stored) => picks.current === pick && setValue(stored),
        () => {},
      )
    }).finally(() => setWriting((n) => n - 1))
  }
  return { value, ready, loaded, write, error, saving }
}
