import type { WebContents } from 'electron'
import { httpUrl } from '../shared/urls'

/** Whether url is the app page itself (same protocol, host and path; a hash or query is fine). */
export function isAppUrl(url: string, appUrl: string): boolean {
  try {
    const a = new URL(url)
    const b = new URL(appUrl)
    return a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname
  } catch {
    return false
  }
}

/**
 * The renderer shows agent output, so nothing it renders may open a window or navigate the app away from its own
 * page. Every new window is denied; evidence links open in the browser only through openExternalUrl.
 */
export function guardNavigation(
  contents: Pick<WebContents, 'setWindowOpenHandler' | 'on'>,
  appUrl: string,
): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url, appUrl)) event.preventDefault()
  })
}

/**
 * Opens url in the default browser through open (shell.openExternal). Only http and https URLs pass: the URL comes
 * from the renderer, which shows generated text, so a file:, javascript: or custom-scheme link is rejected.
 */
export async function openExternalUrl(url: unknown, open: (url: string) => Promise<void>): Promise<void> {
  const parsed = httpUrl(url)
  if (!parsed) throw new Error('Only http and https links open externally')
  await open(parsed.href)
}

/** System Settings at Privacy & Security > Files and Folders, where Chad lets Orbit read a folder macOS guards. */
export const PRIVACY_FILES_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'

/**
 * Opens System Settings at Files and Folders through open (shell.openExternal). The renderer names no URL: this page is
 * the only system one it can open, and openExternalUrl still refuses every other scheme.
 */
export async function openPrivacySettings(open: (url: string) => Promise<void>): Promise<void> {
  await open(PRIVACY_FILES_URL)
}

/**
 * Calls `onReload` when the window starts loading the app again (a reload): the page's own cleanup never runs then. A
 * navigation guardNavigation blocks (a dropped file, a link) and an in-page one leave the page as it is, so they do not
 * count.
 */
export function onAppReload(
  contents: Pick<WebContents, 'on'>,
  appUrl: string,
  onReload: () => void,
): void {
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument && isAppUrl(details.url, appUrl)) onReload()
  })
}
