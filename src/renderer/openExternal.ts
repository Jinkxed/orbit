import { createContext } from 'react'

/**
 * Opens a web link (a ticket's page, a link in an agent's message) in the browser. The shell provides the bridge's (a
 * failure shows on its error line), so the many places a ticket or a message shows need not thread it through; without
 * a provider it opens through the bridge directly.
 */
export const OpenExternal = createContext<(url: string) => void>((url) => {
  window.orbit.openExternal(url).catch((err: unknown) => console.error(`[orbit] opening ${url} failed:`, err))
})
