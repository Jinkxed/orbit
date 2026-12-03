import { createContext } from 'react'

/**
 * Opens a web link (a ticket's page, a link in an agent's message) in the browser. The shell provides the bridge's (a
 * failure shows on its error line), so the many places a ticket or a message shows need not thread it through; without
 * a provider it opens through the bridge directly.
 */
export const OpenExternal = createContext<(url: string) => void>((url) => {
  window.orbit.openExternal(url).catch((err: unknown) => console.error(`[orbit] opening ${url} failed:`, err))
})

/**
 * Opens a link in an agent's message through main, which sends a web link to the browser and opens a local file (one
 * relative to `folder` when it is relative). The shell provides its own (a failure shows on its error line).
 */
export const OpenLink = createContext<(href: string, folder: string | null) => void>((href, folder) => {
  window.orbit.openLink(href, folder).catch((err: unknown) => console.error(`[orbit] opening ${href} failed:`, err))
})
