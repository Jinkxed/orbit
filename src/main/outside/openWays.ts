import type { ExternalSession } from '../store/external'
import type { OpenWays, SessionLinks } from './sources/types'

/**
 * How a session opens, by its provider's source and built only from stored ids: a link to its app (Claude desktop for
 * a session it has, by the desktop's own id; the Codex app for any Codex thread) and the command that resumes it in a
 * terminal; each null when its provider has no source or the session has none.
 */
export function openWays(sources: SessionLinks[], s: Pick<ExternalSession, 'provider' | 'nativeRef' | 'desktopSessionId'>): OpenWays {
  return sources.find((source) => source.provider === s.provider)?.open(s) ?? { url: null, resume: null }
}
