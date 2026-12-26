import { orbitUrl, parseOrbitTarget } from './orbitLinks'

/** Main to renderer: an orbit:// link arrived, so the page takes it with NAVIGATE_PENDING_CHANNEL. Carries nothing. */
export const NAVIGATE_CHANNEL = 'orbit:navigate'
/**
 * Renderer to main: what waits to be shown, cleared as it is taken: a link's session key (`outside:<id>` or `run:<id>`),
 * a canonical Orbit object URL (orbitObjectPlace), or a Settings page (settingsPlace).
 */
export const NAVIGATE_PENDING_CHANNEL = 'orbit:navigate:pending'

const SETTINGS_PREFIX = 'settings:'

/** The pending place that opens Settings at `section` (one of its pages, as SettingsPage names them), not a session. */
export const settingsPlace = (section: string): string => `${SETTINGS_PREFIX}${section}`

/** The Settings section a pending place opens, or null for any other destination. */
export const settingsSectionOf = (place: string): string | null => (place.startsWith(SETTINGS_PREFIX) ? place.slice(SETTINGS_PREFIX.length) : null)

/** The canonical pending place for an Orbit object with a desktop destination. Project navigation is deferred. */
export function orbitObjectPlace(url: string): string | null {
  const target = parseOrbitTarget(url)
  return target && target.kind !== 'session' && target.kind !== 'project' ? orbitUrl(target) : null
}
