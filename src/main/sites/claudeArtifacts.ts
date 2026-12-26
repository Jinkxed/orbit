import type { DatabaseSync } from 'node:sqlite'
import type { Site, SiteSourceId } from '../../shared/sites'
import { storedArtifacts } from '../store/claudeArtifacts'
import type { SessionOf, SiteReader } from './types'

export const CLAUDE_ARTIFACT_SOURCE: SiteSourceId = 'claude-artifacts'

/** An artifact with no title any result gave: its address's last segment names it. */
export const artifactTitle = (url: string, title: string | null): string => title ?? `Artifact ${url.slice(url.lastIndexOf('/') + 1)}`

/**
 * Claude artifacts the sessions published, as the session scan stored them from their own artifact calls
 * (store/claudeArtifacts): each as of its newest publish, by the session that made it, gone once a newer delete showed.
 */
export function claudeArtifactsReader(db: DatabaseSync, sessionOf: SessionOf): SiteReader {
  return {
    id: CLAUDE_ARTIFACT_SOURCE,
    read: async (mode) =>
      storedArtifacts(db).map(
        (a): Site => ({
          key: `${CLAUDE_ARTIFACT_SOURCE}:${a.url}`,
          source: CLAUDE_ARTIFACT_SOURCE,
          provider: 'claude',
          title: artifactTitle(a.url, a.title),
          url: a.url,
          updatedAt: new Date(a.publishedAt).toISOString(),
          session: !mode && a.sessionId ? sessionOf('claude', a.sessionId) : null,
        }),
      ),
  }
}
