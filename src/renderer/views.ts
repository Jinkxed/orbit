import { sessionFromKey, sessionKey } from '../shared/thread'
import type { SessionRef } from '../shared/thread'

/** Where the goal tabs sit: a strip across the top or a rail down the left. */
export type Layout = 'top' | 'left'

/** How the navigation's tabs read, in either layout: their names, or only their icons (the name in a tooltip). */
export type NavLabels = 'text' | 'icons'

/** What the content area shows: the board, Tasks, Agents, Sites, one goal, or one board session's thread. */
export type View =
  | { kind: 'board' }
  | { kind: 'for-you' }
  | { kind: 'agents' }
  | { kind: 'sites' }
  | { kind: 'goal'; id: string }
  | { kind: 'session'; ref: SessionRef }

export const BOARD: View = { kind: 'board' }
export const FOR_YOU: View = { kind: 'for-you' }
export const AGENTS: View = { kind: 'agents' }
export const SITES: View = { kind: 'sites' }
/** Whether a view keeps a composer on its bottom edge. Every kind must answer, so a new tab decides where the usage
 * figures go: beside its composer, or on a row of their own under it (UsageCorner). */
export const HAS_COMPOSER: Record<View['kind'], boolean> = {
  board: true,
  goal: true,
  session: true,
  'for-you': false,
  agents: false,
  sites: false,
}
export const goalView = (id: string): View => ({ kind: 'goal', id })
export const sessionView = (ref: SessionRef): View => ({ kind: 'session', ref })

const SESSION_PREFIX = 'session:'

/** A session started by voice, as its thread takes it up: the words it started with, whose answer voice awaits. */
export interface VoiceStart {
  said: string
}

/** Something to do on arriving at a view, once: a session started by voice, whose voice carries on in its thread. */
export interface ViewIntent {
  voice?: VoiceStart
}

/**
 * A view as one string: 'board', 'for-you', 'agents', 'sites', the goal's id, or 'session:<outside|run>:<id>'. The 'ui.selected' setting
 * and the tab values use it.
 */
export function viewKey(view: View): string {
  if (view.kind === 'goal') return view.id
  if (view.kind === 'session') return SESSION_PREFIX + sessionKey(view.ref)
  return view.kind
}

/** The view a key names; no key, or 'board', is the board. */
export function viewFromKey(key: string | null | undefined): View {
  if (!key || key === 'board') return BOARD
  if (key === 'for-you') return FOR_YOU
  if (key === 'agents') return AGENTS
  if (key === 'sites') return SITES
  if (key.startsWith(SESSION_PREFIX)) {
    const ref = sessionFromKey(key.slice(SESSION_PREFIX.length))
    return ref ? sessionView(ref) : BOARD
  }
  return goalView(key)
}
