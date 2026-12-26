import type { Site } from '../../shared/sites'
import type { CollectionSite } from '../../shared/siteCollections'

type Member = { site: Site | CollectionSite }

/** A group's order: newest update first (a site that does not say when, last), then by title. */
export const newestMemberFirst = (a: Member, b: Member): number =>
  (b.site.updatedAt ?? '').localeCompare(a.site.updatedAt ?? '') || a.site.title.localeCompare(b.site.title)
