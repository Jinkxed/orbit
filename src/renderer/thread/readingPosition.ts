import type { Visit } from '../state/history'

/** Rows and history pages are in document order. Locate the first visible row without measuring the
 * entire conversation. Only a style switch or leaving a scrolled visit needs these measurements. */
function firstVisible(list: Element, top: number): Element | null {
  const rows = list.children
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1
    else high = mid
  }
  const row = rows.item(low)
  return row?.hasAttribute('data-thread-page') && row.firstElementChild ? firstVisible(row.firstElementChild, top) : row
}

export function readingPosition(el: HTMLElement): Visit['readingPosition'] {
  if (el.scrollTop <= 0) return
  const list = el.querySelector('[data-transcript-list]')
  const top = el.getBoundingClientRect().top
  const first = list && firstVisible(list, top)
  // The left-off marker shares a page with the turn immediately after it and may disappear on return.
  let row = first?.hasAttribute('data-thread-message') ? first : first?.nextElementSibling
  // Once the reader scrolls past the transcript, the open requests have their own IDs.
  if (!row) {
    const requests = el.querySelector('[data-approval-list]')
    if (requests) row = firstVisible(requests, top)
  }
  const pending = row?.getAttribute('data-pending-request')
  const id = pending ?? row?.getAttribute('data-thread-message')
  if (!row || !id) return
  const offset = row.getBoundingClientRect().top - top
  if (offset < el.clientHeight) return { id, offset, ...(pending ? { pending: true } : {}) }
}

export function restoreReadingPosition(el: HTMLElement, anchor: Visit['readingPosition'], fallback: number) {
  // Returning at another width can move every timestamp between the margin and a line above
  // its message, even with the same settings. Prefer the recorded row whenever it still exists.
  if (anchor) {
    const attribute = anchor.pending ? 'data-pending-request' : 'data-thread-message'
    const row = el.querySelector(`[${attribute}="${CSS.escape(anchor.id)}"]`)
    if (row) {
      const rect = row.getBoundingClientRect()
      const offset = rect.top - el.getBoundingClientRect().top
      // If the previous offset would hide the whole turn after reflow, show its beginning.
      el.scrollTop += offset - (anchor.offset <= -rect.height ? 0 : anchor.offset)
      return
    }
  }
  el.scrollTop = fallback
}
