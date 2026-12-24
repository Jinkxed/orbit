const titles = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Sort visible rows only. Provider lists keep their original (recent) order. */
export function byTitle(a: { title: string }, b: { title: string }) {
  return titles.compare(a.title, b.title)
}
