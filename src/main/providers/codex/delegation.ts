/**
 * How Codex records a request its live voice hands to the agent: a user message wrapping what Chad said in
 * `<realtime_delegation>\n  <input>...</input>\n  <transcript_delta>...</transcript_delta>\n</realtime_delegation>`.
 */
const DELEGATION_RE = /^\s*<realtime_delegation>\s*<input>([\s\S]*?)<\/input>/

/** The request inside a live voice delegation (trimmed), or null when the text is not one. */
export function delegationInput(text: string): string | null {
  const m = DELEGATION_RE.exec(text)
  return m ? m[1]!.trim() : null
}

/** A user message as the thread shows it: a delegation's request without its wrapper, anything else as is. */
export const unwrapDelegation = (text: string): string => delegationInput(text) ?? text
