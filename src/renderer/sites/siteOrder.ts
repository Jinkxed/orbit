import type { SiteMember } from '../../shared/siteGroups'

/** A group's order: newest update first (a site that does not say when, last), then by title. */
export const newestMemberFirst = (a: SiteMember, b: SiteMember): number =>
  (b.site.updatedAt ?? '').localeCompare(a.site.updatedAt ?? '') || a.site.title.localeCompare(b.site.title)
