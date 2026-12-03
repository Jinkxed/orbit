/** Main to renderer: an orbit:// link arrived, so the page takes it with NAVIGATE_PENDING_CHANNEL. Carries nothing. */
export const NAVIGATE_CHANNEL = 'orbit:navigate'
/** Renderer to main: the session key (`outside:<id>` or `run:<id>`) of the link waiting to be shown, cleared as it is taken. */
export const NAVIGATE_PENDING_CHANNEL = 'orbit:navigate:pending'
