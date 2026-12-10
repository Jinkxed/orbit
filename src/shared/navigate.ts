/** Main to renderer: an orbit:// link arrived, so the page takes it with NAVIGATE_PENDING_CHANNEL. Carries nothing. */
export const NAVIGATE_CHANNEL = 'orbit:navigate'
/**
 * Renderer to main: what waits to be shown, cleared as it is taken: a link's session key (`outside:<id>` or `run:<id>`),
 * or RELEASE_NOTES_PLACE.
 */
export const NAVIGATE_PENDING_CHANNEL = 'orbit:navigate:pending'

/** The pending place that opens Settings > Release notes (the menu bar's release notifications), not a session. */
export const RELEASE_NOTES_PLACE = 'settings:releases'
