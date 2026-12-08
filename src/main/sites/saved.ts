/**
 * A network source's last fetch, kept in the data root across launches, so the Sites tab lists it at once on a new launch
 * instead of waiting on a fetch (each one starts a CLI and reads every page). Only what a row shows is kept.
 */
import { msFromIso } from '../../shared/dates'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { writePrivateJson } from '../fsAtomic'
import { parseJsonObject, readTextSync } from '../jsonl'

export interface SavedFetch<T> {
  value: T
  /** Epoch ms of the fetch it holds; null when that fetch did not work in full, or the time is unknown. */
  fetchedAt: number | null
}

export interface SiteStore<T> {
  /** What the file holds, or null when there is no file or it is not one `parse` reads. */
  load(): SavedFetch<T> | null
  /** Replaces the file. A failed write is logged and changes nothing in memory: the fetch it holds still lists. */
  save(saved: SavedFetch<T>): void
}

/** The store in `file` (0600, its folder 0700), its value read back through `parse`, which answers null for a bad one. */
export function siteStore<T>(file: string, parse: (raw: unknown) => T | null): SiteStore<T> {
  return {
    load() {
      let text: string | null
      try {
        text = readTextSync(file)
      } catch (err) {
        console.warn(`[sites] could not read ${file}: ${errorMessage(err)}`)
        return null
      }
      if (text === null) return null
      const raw = parseJsonObject(text)
      const value = isRecord(raw) ? parse(raw['value']) : null
      if (value === null || !isRecord(raw)) {
        console.warn(`[sites] ${file} is not a saved copy Orbit reads; the next fetch replaces it`)
        return null
      }
      return { value, fetchedAt: typeof raw['fetchedAt'] === 'string' ? msFromIso(raw['fetchedAt']) : null }
    },
    save({ value, fetchedAt }) {
      try {
        writePrivateJson(file, { fetchedAt: fetchedAt === null ? null : new Date(fetchedAt).toISOString(), value })
      } catch (err) {
        console.warn(`[sites] could not save ${file}: ${errorMessage(err)}`)
      }
    },
  }
}

/** Each item of `raw` that `item` reads (one it no longer reads is left out, as a fetch leaves it out), or null when `raw` is no array. */
export function savedList<T>(raw: unknown, item: (v: unknown) => T | null): T[] | null {
  return Array.isArray(raw) ? raw.map(item).filter((v): v is T => v !== null) : null
}
