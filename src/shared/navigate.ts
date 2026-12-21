/** Main to renderer: an orbit:// link arrived, so the page takes it with NAVIGATE_PENDING_CHANNEL. Carries nothing. */
export const NAVIGATE_CHANNEL = 'orbit:navigate'
/**
 * Renderer to main: what waits to be shown, cleared as it is taken: a link's session key (`outside:<id>` or `run:<id>`),
 * or a Settings page (settingsPlace).
 */
export const NAVIGATE_PENDING_CHANNEL = 'orbit:navigate:pending'

const SETTINGS_PREFIX = 'settings:'

/** The pending place that opens Settings at `section` (one of its pages, as SettingsPage names them), not a session. */
export const settingsPlace = (section: string): string => `${SETTINGS_PREFIX}${section}`

/** The Settings section a pending place opens; null when it names a session. */
export const settingsSectionOf = (place: string): string | null => (place.startsWith(SETTINGS_PREFIX) ? place.slice(SETTINGS_PREFIX.length) : null)
