import { versionAtLeast } from './models'
import type { UpdateState } from './types'

/** Nothing downloaded, downloading or failed. */
export const NO_UPDATE: UpdateState = { ready: null, downloading: null, failed: null }

/**
 * Whether a check that found `latest` as the newest release downloads it: only when it is newer than the running Orbit
 * (`newer`, the feed's own comparison), is not the one downloading, and is later than the downloaded update (a release
 * pulled from the feed never puts an older build in its place).
 */
export const shouldDownload = (latest: string, newer: boolean, state: UpdateState): boolean =>
  newer && latest !== state.downloading && (state.ready === null || !versionAtLeast(state.ready, latest))
