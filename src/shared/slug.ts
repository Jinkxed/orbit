/** Filesystem-safe slug: lowercase a-z0-9 joined by single dashes. Never empty. */
export function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return capSlug(slug) || 'goal'
}

export const SLUG_MAX = 60

/** At most SLUG_MAX characters, cut between words (at a hyphen) when the slug has one in reach. */
function capSlug(slug: string): string {
  if (slug.length <= SLUG_MAX) return slug
  if (slug[SLUG_MAX] === '-') return slug.slice(0, SLUG_MAX)
  const head = slug.slice(0, SLUG_MAX)
  const cut = head.lastIndexOf('-')
  return cut > 0 ? head.slice(0, cut) : head
}

/** Returns base, or base-2, base-3, ... until it is not in taken. */
export function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}
