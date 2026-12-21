import type { WebContents } from 'electron'
import { httpUrl } from '../shared/urls'

/** Orbit's own page, set once at launch before any window or IPC exists. Until then nothing is Orbit's page. */
let orbitPage: URL | null = null

/**
 * Sets Orbit's own page: the page on Orbit's scheme (./appScheme), or the dev server's under a dev launch. A file: URL
 * is refused, since every local HTML file shares that origin.
 */
export function setOrbitPage(url: string): void {
  const page = new URL(url)
  if (page.protocol === 'file:') throw new Error('Orbit’s page is never a file: URL')
  orbitPage = page
}

/**
 * Whether url is Orbit's own page (same protocol, host and path; a hash or query is fine): the page on Orbit's scheme,
 * or the dev server's under a dev launch. Every check that trusts a page (IPC senders, permissions, navigation, a
 * reload) asks here, so the page moving elsewhere changes one place.
 */
export function isOrbitPage(url: string): boolean {
  if (!orbitPage) return false
  try {
    const u = new URL(url)
    return u.protocol === orbitPage.protocol && u.host === orbitPage.host && u.pathname === orbitPage.pathname
  } catch {
    return false
  }
}

/**
 * The renderer shows agent output, so nothing it renders may open a window, attach a webview or navigate away from
 * Orbit's page. Applied to every web contents Orbit makes, its window's and any made later. Evidence links open in the
 * browser only through openExternalUrl.
 */
export function guardWebContents(contents: Pick<WebContents, 'setWindowOpenHandler' | 'on'>): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event, url) => {
    if (!isOrbitPage(url)) event.preventDefault()
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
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
 * navigation guardWebContents blocks (a dropped file, a link) and an in-page one leave the page as it is, so they do not
 * count.
 */
export function onAppReload(contents: Pick<WebContents, 'on'>, onReload: () => void): void {
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument && isOrbitPage(details.url)) onReload()
  })
}
