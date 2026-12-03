import { join } from 'node:path'
import { writeFileAtomic } from '../fsAtomic'
import type { ForwardedNotify } from './protocol'

/**
 * Records that a Claude session waits on Chad: the marker `<dir>/<session_id>.json` the Claude source reads
 * ({session_id, transcript_path, at}), the same one the forwarder leaves when Orbit is closed, so the wait survives
 * Orbit quitting. Written whole (owner-readable), replacing any earlier marker of that session.
 */
export function writeApprovalSignal(dir: string, notify: ForwardedNotify, at: number): Promise<void> {
  const marker = { session_id: notify.sessionId, transcript_path: notify.transcriptPath, at }
  return writeFileAtomic(join(dir, `${notify.sessionId}.json`), `${JSON.stringify(marker)}\n`, 0o644)
}
