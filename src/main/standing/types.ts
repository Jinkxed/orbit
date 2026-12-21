import type { StandingAgent, StandingSourceId } from '../../shared/standing'

/**
 * One provider store's standing agents (the Agents tab). Each reader is the only code that knows its store; read only
 * on every store it touches.
 */
export interface StandingReader {
  id: StandingSourceId
  /**
   * Its standing agents now. Empty when the store does not exist or holds none (the provider is not installed, nothing
   * is scheduled): that is not a problem. Throws when the store exists but cannot be read or its shape is not the one
   * expected; the message says which, in a sentence the tab can show.
   */
  read(): Promise<StandingAgent[]>
  /**
   * The link that opens one of its agents (`id`: its key without the `<source>:` prefix), or that agent's run `runId`:
   * a provider app deep link or an https page, built from what the store holds now. Null when there is none.
   */
  link(id: string, runId?: string): Promise<string | null>
  /**
   * For a source read over the network (a cloud list): fetches it again; read() answers from the last fetch. A refresh
   * while a fetch runs joins it, unless `force` (Chad's Refresh): then that fetch is stopped and a new one started.
   */
  refresh?(force?: boolean): Promise<void>
  /** For stores otherwise kept up to date by a scan or subscription. Only the Refresh button requests a fresh lookup. */
  manualRefresh?(signal: AbortSignal): Promise<void>
  /** A live source can recover between clicks. Recheck its warning with every read. */
  warning?(): string | undefined
  /**
   * Stops whatever it still runs (a fetch's process), when Orbit quits. Settles once what it stopped is gone: the
   * process has exited and its scratch folder is removed. Never rejects.
   */
  dispose?(): Promise<void>
}
