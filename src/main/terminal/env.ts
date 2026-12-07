/** The environment of what runs in Orbit's terminals. */
import { INHERITED_SESSION_VARS } from '../providers/claude/binary'
import { NOT_ADOPTED, NOT_ADOPTED_PREFIXES } from '../shell'

/** Of Orbit's own variables, what nothing in a terminal should see: what a launch never adopts, Orbit's, a session's. */
const DROPPED = new Set([...NOT_ADOPTED, ...INHERITED_SESSION_VARS])
const DROPPED_PREFIXES = [...NOT_ADOPTED_PREFIXES, 'ORBIT_']

/**
 * What a terminal's program gets: `env`'s set variables, less Orbit's, Electron's and the session ties Orbit may have
 * inherited (CLAUDECODE and the like), named as a color terminal (xterm-256color, truecolor) whose program is Orbit, as
 * Terminal.app names itself Apple_Terminal.
 */
export function ptyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || DROPPED.has(name) || DROPPED_PREFIXES.some((p) => name.startsWith(p))) continue
    out[name] = value
  }
  return { ...out, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Orbit' }
}
