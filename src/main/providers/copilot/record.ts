import { constants } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isUuid } from '../../../shared/guards'

// Darwin's O_NOFOLLOW_ANY protects ancestors too and replaces O_NOFOLLOW.
const NOFOLLOW = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
export const COPILOT_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW

export const copilotHome = (env = process.env): string => resolve(env.COPILOT_HOME || join(env.HOME || homedir(), '.copilot'))

/** Allow redirecting the profile, but never a session folder inside it. Readers also reject symlinked files. */
export class SessionSymlinkError extends Error {}

export async function eventFile(id: string, home = copilotHome()): Promise<string> {
  if (!isUuid(id)) throw new Error('Invalid Copilot session id.')
  const session = join(await realpath(home), 'session-state', id)
  if (await realpath(session) !== session) throw new SessionSymlinkError('Copilot history path contains a symlink')
  return join(session, 'events.jsonl')
}

export function finalAnswer(data: Record<string, unknown>): string | null {
  const tools = data.toolRequests
  if (tools !== undefined && (!Array.isArray(tools) || tools.length)) return null
  return typeof data.content === 'string' && data.content.trim() ? data.content : null
}
