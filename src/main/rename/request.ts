/** The Claude desktop app's own tool that names the session it runs in; Orbit asks the session to call it. */
export const RENAME_TOOL = 'mcp__ccd_session_mgmt__set_session_title'

/** The only answer the request asks Claude for. */
export const RENAME_ANSWER = 'Renamed.'

/** How every rename request Orbit posts into a Claude session begins, so its transcript lines can be recognized. */
export const RENAME_REQUEST_PREFIX = `Orbit rename request: call ${RENAME_TOOL}`

/** The one message Orbit posts into a Claude session's inbox to rename it. */
export const renameRequestText = (title: string): string =>
  `${RENAME_REQUEST_PREFIX} with session_id "self" and title ${JSON.stringify(title)}. Do nothing else, and reply with only: ${RENAME_ANSWER}`
