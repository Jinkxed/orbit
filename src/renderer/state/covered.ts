import { createContext, useContext } from 'react'

/**
 * Whether something (Settings) covers the view: it stays mounted, keeping drafts, voice and scroll, but is not being
 * looked at, so its output does not count as seen.
 */
export const Covered = createContext(false)

export const useCovered = () => useContext(Covered)

/** Whether first-run setup covers the whole app: everything but the setup page is out of reach, Settings included. */
export const SetupCovers = createContext(false)

export const useSetupCovers = () => useContext(SetupCovers)
