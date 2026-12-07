/**
 * Sites: the pages Chad's agents published or others shared with him, across providers (the Sites tab). Claude
 * artifacts, as his sessions' own Artifact calls showed them, and ChatGPT Sites, his and those shared with him to edit,
 * as Codex's Sites connector lists them. Each source in main
 * (src/main/sites/) is the only place that knows its store; the tab renders these records and never branches on
 * provider. Management stays in each provider's own gallery (SITE_SOURCES).
 */

import type { CollectionProblem, SiteCollection } from './siteCollections'
import type { SessionRef } from './thread'
import type { Provider } from './types'

/** Where a site was read from. */
export type SiteSourceId = 'claude-artifacts' | 'chatgpt-sites'

/** The Orbit session that published a site, as the board would open it: a run under its goal, or a session on Home. */
export interface SiteSession {
  ref: SessionRef
  /** The goal its run is filed under; null for a session on Home. */
  goalId: string | null
  /** Its name, as Orbit names it on the board or its goal. */
  title: string
}

export interface Site {
  /** `${source}:${id}`, stable across reads. */
  key: string
  source: SiteSourceId
  provider: Provider
  title: string
  /** Its address: always an https page on the provider's own host (main checks it). */
  url: string
  /** ISO time it was last published or updated; null when unknown. */
  updatedAt: string | null
  /** The Orbit session that published it last; null when Orbit does not list that session. */
  session: SiteSession | null
}

/** What a source is called on the tab, whose mark it carries, and the provider's own page that lists its sites. */
export interface SiteSource {
  name: string
  provider: Provider
  gallery: string
}

export const SITE_SOURCES: Record<SiteSourceId, SiteSource> = {
  'claude-artifacts': { name: 'Claude artifacts', provider: 'claude', gallery: 'https://claude.ai/code/artifacts' },
  // learn.chatgpt.com/codex/sites/managing-a-site links the sites list as "sites in ChatGPT" (read 2026-12-07).
  'chatgpt-sites': { name: 'ChatGPT Sites', provider: 'codex', gallery: 'https://chatgpt.com/sites' },
}

/** A source that could not be read: the tab says so in its section instead of going quiet. */
export interface SiteProblem {
  source: SiteSourceId
  message: string
}

/** What `sites.list` answers. A source with nothing to show adds nothing. */
export interface SiteList {
  sites: Site[]
  problems: SiteProblem[]
  /** The site MCPs' collections (siteCollections.ts), each a section of its own before the sources'. */
  collections: SiteCollection[]
  /** Each installed agent CLI that could not be checked for site collections on the last read, and why. */
  collectionProblems: CollectionProblem[]
}

/** Arriving on the Sites tab fetches the network sources again only when their last fetch is older than this. */
export const SITES_REFRESH_AFTER_MS = 5 * 60_000
