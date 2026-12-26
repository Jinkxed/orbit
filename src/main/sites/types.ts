import type { Site, SiteSession, SiteSourceId } from '../../shared/sites'
import type { Provider } from '../../shared/types'

export interface SiteEdits {
  titleOf(siteKey: string): string | null
  siteKeys(threadId: string): readonly string[]
  threadOf(siteKey: string): string | null
}

/**
 * One provider's published sites (the Sites tab). Each reader is the only code that knows its store; read only on
 * every store it touches.
 */
export interface SiteReader {
  id: SiteSourceId
  /** Indexed latest-edit metadata from the current local result. */
  edits?: SiteEdits
  accountChanged?(): void
  /**
   * Its sites now. Empty when the store holds none or the provider is not installed: that is not a
   * problem. Throws when the store cannot be read; the message says why, in a sentence the tab can show.
   */
  read(mode?: 'pins'): Promise<Site[]>
  /**
   * For a source read over the network: fetches it again; read() answers from the last fetch. A refresh while a fetch
   * runs joins it, unless `force` (Chad's Refresh): then that fetch is stopped and a new one started.
   */
  refresh?(force?: boolean): Promise<RefreshResult>
  /**
   * When the fetch its saved copy held at launch was made (epoch ms), so a launch within SITES_REFRESH_AFTER_MS of it
   * fetches nothing on arrival; null with no saved copy, or one from a fetch that did not work in full.
   */
  readonly savedAt?: number | null
  /** Stops whatever it still runs, when Orbit quits; settles once that is gone. Never rejects. */
  dispose?(): Promise<void>
}

/**
 * What a fetch did: whether what it found differs from the last fetch, and whether it worked (a failed one is no fresh
 * fetch). `ok` null: it was stopped (a forced refresh replaced it, or Orbit quits), so it says nothing of freshness; the
 * fetch that replaced it does.
 */
export interface RefreshResult {
  changed: boolean
  ok: boolean | null
}

/** A fetch a forced refresh or the quit stopped, or one asked for once Orbit quits: it wrote nothing and says nothing of freshness. */
export const STOPPED: RefreshResult = { changed: false, ok: null }

/** The Orbit session a provider session is, for a row's session link; null when Orbit does not list it. */
export type SessionOf = (provider: Provider, nativeRef: string) => SiteSession | null
