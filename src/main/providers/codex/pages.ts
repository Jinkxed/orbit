import type { Thread } from './protocol/v2/Thread'
import type { ThreadListParams } from './protocol/v2/ThreadListParams'
import type { ThreadListResponse } from './protocol/v2/ThreadListResponse'

/** One page of an app-server list: its items and the cursor of the next page, empty or null after the last. */
export interface Page<T> {
  data: T[]
  nextCursor: string | null
}

/**
 * Every item of a cursor-paged app-server list, page after page from `page(null)` through the first match or the last page.
 * Throws, naming `what`, when the server hands back a cursor already followed: the list would loop forever, and what
 * was read so far is not the whole list.
 */
export async function allPages<T>(what: string, page: (cursor: string | null) => Promise<Page<T>>, signal?: AbortSignal, through?: (item: T) => boolean): Promise<T[]> {
  const items: T[] = []
  const followed = new Set<string>()
  let cursor: string | null = null
  do {
    signal?.throwIfAborted()
    const next: Page<T> = await page(cursor)
    signal?.throwIfAborted()
    for (const item of next.data) {
      items.push(item)
      if (through?.(item)) return items
    }
    cursor = next.nextCursor || null
    if (cursor !== null && followed.has(cursor)) throw new Error(`the codex app-server repeated a page of ${what}`)
    if (cursor !== null) followed.add(cursor)
  } while (cursor !== null)
  return items
}

/** thread/list page size. */
export const CODEX_PAGE_SIZE = 50
/** At most this many thread/list pages per listing (10,000 threads), whatever cursors the server hands back. */
export const CODEX_MAX_PAGES = 200

/** The one call listing needs from a Codex app-server connection (CodexAdapter.call). */
export interface CodexCaller {
  call<T = unknown>(method: string, params: unknown): Promise<T>
}

/**
 * thread/list's pages for `params` (the cursor set per page), in order, until the last page, a cursor already
 * followed (a server handing back the same page would loop forever), or CODEX_MAX_PAGES pages.
 */
export async function* codexThreadPages(codex: CodexCaller, params: Omit<ThreadListParams, 'cursor'>): AsyncGenerator<Thread[]> {
  let cursor: string | null = null
  const seenCursors = new Set<string>()
  for (let pages = 0; pages < CODEX_MAX_PAGES; pages++) {
    const page: ThreadListResponse = await codex.call<ThreadListResponse>('thread/list', { ...params, cursor } satisfies ThreadListParams)
    yield page.data
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) return
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

/** A call past its deadline: it may still have reached the app-server and act there. */
export class CallTimeoutError extends Error {
  /** For a turn/start or turn/steer: its turn may still land, and this settles once it did (landing). */
  afloat?: Promise<void>
}
