import { APP_PAGE_URL } from '../../src/main/appScheme'
import { setOrbitPage } from '../../src/main/navigation'

/** The page tests treat as Orbit's own (the packaged page, on Orbit's scheme); importing this file makes it so for the test file. */
export const ORBIT_PAGE = APP_PAGE_URL
/** The file: page builds before Orbit's scheme loaded, which shares its origin with every local HTML file. */
export const OLD_FILE_PAGE = 'file:///Applications/Orbit.app/Contents/Resources/app.asar/out/renderer/index.html'
setOrbitPage(ORBIT_PAGE)

/** An IPC event from the main frame of Orbit's page, sent by `sender` (given a main frame on that page). */
export function orbitEvent(sender: object = {}) {
  const mainFrame = { url: ORBIT_PAGE }
  return { sender: Object.assign(sender, { mainFrame }), senderFrame: mainFrame }
}

/** IPC events no handler may answer: no frame at all, a subframe of Orbit's page, and its main frame on another page. */
export function strangerEvents(): object[] {
  const otherPage = orbitEvent()
  otherPage.senderFrame.url = 'https://example.com/'
  return [{}, { sender: {}, senderFrame: null }, { ...orbitEvent(), senderFrame: { url: ORBIT_PAGE } }, otherPage]
}
