import { createContext } from 'react'
import { PROVIDER_NAME } from '../shared/providerNames'
import type { OrbitBridge } from '../shared/types'
import type { OrbitLink } from '../shared/orbitLinks'
import { oneLine } from '../shared/text'

/**
 * The name a session's orbit:// link shows in an agent's message: the board's name for the session it names (by its
 * card key, `provider:nativeRef`), null when the board lists no such session. The shell provides the board's names.
 */
export const SessionNames = createContext<(link: OrbitLink) => string | null>(() => null)

// Dismissed outside sessions remain addressable even though they never appear on the board.
export const SessionLinkCheck = createContext<OrbitBridge['isDismissedSessionLink'] | null>(null)

/** The most characters a session link's name shows in a sentence (an untitled session's name is its first message). */
const SESSION_LINK_MAX = 60

/** The words a session link shows: its name on one short line, else the provider's session and the start of its id. */
export const sessionLinkLabel = (link: OrbitLink, name: string | null): string =>
  name ? oneLine(name, SESSION_LINK_MAX) : `${PROVIDER_NAME[link.provider]} session ${link.ref.slice(0, 8)}`
