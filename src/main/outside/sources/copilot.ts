import { lstat } from 'node:fs/promises'
import { copilotHome, eventFile, SessionSymlinkError } from '../../providers/copilot/record'
import { isUuid } from '../../../shared/guards'
import { resumeCommand } from '../../../shared/runs'
import { isMissing } from '../../fsErrors'
import { parseCopilotThread } from '../thread/copilot'
import type { SessionSource } from './types'

async function existingCopilotRecord(ref: string, home?: string): Promise<string | null> {
  if (!isUuid(ref)) return null
  try {
    const path = await eventFile(ref, home)
    return (await lstat(path)).isFile() ? path : null
  } catch (error) {
    if (isMissing(error) || error instanceof SessionSymlinkError) return null
    throw error
  }
}

/** Read and open known Copilot sessions without listing or watching the profile for outside sessions. */
export function copilotSource(deps: { readHistory: SessionSource['readHistory']; home?: string }): SessionSource {
  return {
    provider: 'copilot',
    list: async () => [],
    cursorCap: (listStart) => listStart,
    folders: () => [],
    readHistory: async (ref, through) => isUuid(ref) ? deps.readHistory(ref, through) : null,
    recordPath: (ref) => existingCopilotRecord(ref, deps.home),
    recordLookup: () => ({
      root: () => deps.home ?? copilotHome(),
      find: ref => existingCopilotRecord(ref, deps.home),
    }),
    parseThread: parseCopilotThread,
    open: ({ nativeRef }) => ({
      url: null,
      resume: isUuid(nativeRef) ? resumeCommand({ provider: 'copilot' }, nativeRef, process.env.ORBIT_COPILOT_BIN || undefined) : null,
    }),
  }
}
