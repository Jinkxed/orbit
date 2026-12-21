import type { Session } from 'electron'
import { isOrbitPage } from './navigation'
import { warnOnce } from './skills/common'

/** A permission a page asks for (a request) or checks (a query), as both of Electron's handlers describe it. */
export interface PermissionAsk {
  permission: string
  /** The asking frame's URL; missing when Electron gives none. */
  url: string | undefined
  isMainFrame: boolean
  /** For 'media': the kinds asked for (a request names a list, a check one kind). */
  mediaTypes?: readonly string[]
}

/**
 * What Orbit's page uses: the microphone for voice (live voice and dictation both open it in the page), writing the
 * clipboard for its Copy buttons, and reading it so the paste-a-screenshot choice follows the clipboard (the
 * clipboardchange event fires before any click only with this). Camera, screen capture and every other permission are
 * refused.
 */
const ALLOWED = new Set(['media', 'clipboard-sanitized-write', 'clipboard-read'])

/** Whether to grant `ask`: only to the main frame of Orbit's own page, only what that page uses, and of media only the mic. */
export function allowPermission(ask: PermissionAsk): boolean {
  if (!ask.isMainFrame || !ask.url || !isOrbitPage(ask.url) || !ALLOWED.has(ask.permission)) return false
  if (ask.permission !== 'media') return true
  const types = ask.mediaTypes ?? []
  return types.length > 0 && types.every((type) => type === 'audio')
}

/** allowPermission's answer, a denial logged once for each permission (and media kinds). */
function decide(ask: PermissionAsk): boolean {
  if (allowPermission(ask)) return true
  const what = ask.mediaTypes ? `${ask.permission} (${ask.mediaTypes.join(', ')})` : ask.permission
  warnOnce(`permission\0${what}`, `denied permission ${what}`)
  return false
}

/** Both of Electron's permission handlers on `session`, deciding by allowPermission. */
export function guardPermissions(session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined
    callback(decide({ permission, url: details.requestingUrl, isMainFrame: details.isMainFrame, mediaTypes }))
  })
  session.setPermissionCheckHandler((_contents, permission, _origin, details) =>
    decide({
      permission,
      url: details.requestingUrl,
      isMainFrame: details.isMainFrame,
      mediaTypes: details.mediaType ? [details.mediaType] : undefined,
    }),
  )
}
