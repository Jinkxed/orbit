import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import type { ThreadItem } from '../../shared/thread'

/**
 * Where Chad left off in each session's thread: the newest item that was on screen and how big it was then, by session
 * key. An item can grow under its id (tool calls join the group before them, text joins its message), so its size says
 * whether part of it is new. Kept in the renderer's localStorage, newest session last, trimmed to the most recent KEEP.
 */
const STORE = 'orbit.thread.leftOff'
const KEEP = 500

export interface LeftOff {
  item: string
  size: number
}

/** How much an item holds: its calls, or the length of its text or output. */
export const itemSize = (item: ThreadItem): number =>
  item.kind === 'tools' ? item.calls.length : item.kind === 'shell' ? item.stdout.length + item.stderr.length : item.text.length

const isLeftOff = (v: unknown): v is LeftOff => isRecord(v) && typeof v['item'] === 'string' && typeof v['size'] === 'number'

function readAll(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(STORE)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) return parsed
    console.warn('[thread] where you left off: the saved places are damaged; starting over')
  } catch (err) {
    console.warn(`[thread] where you left off: the saved places cannot be read: ${errorMessage(err)}`)
  }
  return {}
}

/** Where Chad last was at the end of this session's thread, or null when he has not seen it. */
export function readLeftOff(key: string): LeftOff | null {
  const saved = readAll()[key]
  return isLeftOff(saved) ? saved : null
}

/** Records where Chad now is at the end of this session's thread. Storage can be unavailable: then not remembered, and said so. */
export function saveLeftOff(key: string, place: LeftOff): void {
  const all = readAll()
  delete all[key]
  all[key] = place
  const keys = Object.keys(all)
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP))) delete all[old]
  try {
    localStorage.setItem(STORE, JSON.stringify(all))
  } catch (err) {
    console.warn(`[thread] where you left off not saved: ${errorMessage(err)}`)
  }
}

/** Write once per new item while streaming. On leaving, persist the last size seen under that id. */
export function leftOffWriter(key: string) {
  let saved: LeftOff | null = null
  let latest: LeftOff | null = null
  const flush = () => {
    if (!latest || latest === saved) return
    saveLeftOff(key, latest)
    saved = latest
  }
  return {
    note(place: LeftOff) {
      latest = place
      if (place.item !== saved?.item) flush()
    },
    flush,
  }
}

/**
 * The item the marker sits above: the one after the place, or the place itself when it grew since; none when nothing
 * came after it, or the place is no longer in the thread.
 */
export function markBefore(place: LeftOff | null, items: ThreadItem[]): string | null {
  if (!place) return null
  const at = items.findIndex((i) => i.id === place.item)
  if (at === -1) return null
  if (itemSize(items[at]!) !== place.size) return items[at]!.id
  return items[at + 1]?.id ?? null
}
