// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { allPages, type Page } from '../../../src/main/providers/codex/pages'

/** A server answering `pages` in order, recording the cursor each request carried. */
function server(pages: Page<number>[]) {
  const cursors: (string | null)[] = []
  const page = async (cursor: string | null) => {
    cursors.push(cursor)
    return pages[cursors.length - 1]!
  }
  return { page, cursors }
}

describe('allPages', () => {
  it('reads page after page, each with the cursor the last named, until a page names none', async () => {
    const s = server([{ data: [1, 2], nextCursor: 'b' }, { data: [3], nextCursor: 'c' }, { data: [4], nextCursor: null }])
    await expect(allPages('test/list', s.page)).resolves.toEqual([1, 2, 3, 4])
    expect(s.cursors).toEqual([null, 'b', 'c'])
  })

  it('ends at an empty cursor, as the end of the list', async () => {
    const s = server([{ data: [1], nextCursor: '' }])
    await expect(allPages('test/list', s.page)).resolves.toEqual([1])
    expect(s.cursors).toEqual([null])
  })

  it('fails, naming the list, when the server hands back a cursor already followed, rather than return part of it', async () => {
    const s = server([{ data: [1], nextCursor: 'b' }, { data: [2], nextCursor: 'c' }, { data: [3], nextCursor: 'b' }])
    await expect(allPages('test/list', s.page)).rejects.toThrow('the codex app-server repeated a page of test/list')
    expect(s.cursors).toEqual([null, 'b', 'c'])
  })
})
