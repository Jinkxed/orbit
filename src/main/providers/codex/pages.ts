/** One page of an app-server list: its items and the cursor of the next page, empty or null after the last. */
export interface Page<T> {
  data: T[]
  nextCursor: string | null
}

/**
 * Every item of a cursor-paged app-server list, page after page from `page(null)` until a page names no next cursor.
 * Throws, naming `what`, when the server hands back a cursor already followed: the list would loop forever, and what
 * was read so far is not the whole list.
 */
export async function allPages<T>(what: string, page: (cursor: string | null) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = []
  const followed = new Set<string>()
  let cursor: string | null = null
  do {
    const next: Page<T> = await page(cursor)
    for (const item of next.data) items.push(item)
    cursor = next.nextCursor || null
    if (cursor !== null && followed.has(cursor)) throw new Error(`the codex app-server repeated a page of ${what}`)
    if (cursor !== null) followed.add(cursor)
  } while (cursor !== null)
  return items
}
