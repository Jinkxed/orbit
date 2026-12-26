export const PAGE = 20
const ESTIMATED_ROW = 100

/** Unseen cards reserve estimated space. A sparse Fenwick tree stores just the
 * corrections, so measuring a batch never walks all the batches below it.
 * Indices are one-based. Stop at the largest positive signed bit index. */
export class PreviousPages {
  private tail?: { count: number; height: number }
  private corrections = new Map<number, number>()

  offset(page: number, count: number): number {
    // A partial page is always last. Its correction must never apply to
    // a full page at the same index when the list grows or shrinks.
    if (page * PAGE > count) {
      const tail = this.tail?.count === count ? this.tail.height : (count % PAGE) * ESTIMATED_ROW
      return this.offset(page - 1, count) + tail
    }
    let y = page * PAGE * ESTIMATED_ROW
    for (let i = page; i > 0; i -= i & -i) y += this.corrections.get(i) ?? 0
    return y
  }

  measure(page: number, count: number, height: number) {
    if ((page + 1) * PAGE > count) {
      this.tail = { count, height }
      return
    }
    const delta = height - (this.offset(page + 1, count) - this.offset(page, count))
    if (!delta) return
    for (let i = page + 1; i <= 0x40000000; i += i & -i) {
      this.corrections.set(i, (this.corrections.get(i) ?? 0) + delta)
    }
  }

  pageAt(y: number, count: number) {
    let low = 0, high = Math.ceil(count / PAGE)
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (this.offset(mid, count) <= y) low = mid
      else high = mid
    }
    return low
  }
}
