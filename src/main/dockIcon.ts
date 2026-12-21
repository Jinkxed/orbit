import type { DatabaseSync } from 'node:sqlite'
import { app, nativeImage } from 'electron'
import { errorMessage } from '../shared/errors'
import { setupDone } from '../shared/sending'
import { getSetting, setSetting } from './store/settings'

/** The marker belongs to the artwork, so the refresh works even when an upgrade skips releases. */
export function refreshVortexIcon(db: DatabaseSync, release: 'first' | 'returning'): void {
  const key = 'orbit.vortexIcon'
  try {
    if (getSetting(db, key) !== null) return
    // Before release notes, even a quit partway through setup left a record. Fresh installs only need the marker.
    if (release === 'returning' || getSetting(db, 'orbit.lastQuitAt') !== null || setupDone((k) => getSetting(db, k))) {
      const icon = nativeImage.createFromNamedImage('NSApplicationIcon')
      if (!app.dock || icon.isEmpty()) throw new Error('No application icon available')
      app.dock.setIcon(icon)
      // Release the temporary override so AppKit keeps following the Mac's icon appearance.
      app.dock.setIcon(nativeImage.createEmpty())
    }
    setSetting(db, key, '1')
  } catch (err) {
    console.warn(`[orbit] could not refresh the Dock icon: ${errorMessage(err)}`)
  }
}
