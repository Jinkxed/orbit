import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { MAX_IMAGE_BYTES } from '../../../shared/attachments'
import { resumeCommand } from '../../../shared/runs'
import { imageDataUrl } from '../../../shared/thread'
import { AGY_HOME, existingGeminiRecord, geminiBrainDir, geminiRecordPath, type GeminiMedia } from '../../providers/gemini/transcript'
import type { ProviderHistory } from '../../providers/types'
import { parseGeminiThread } from '../thread/gemini'
import type { SessionSource } from './types'

/** The folder agy saves a session's attached images in, under the session's own brain folder. */
const UPLOADS_DIR = '.user_uploaded'
/**
 * How much loaded image data is kept, oldest dropped first; agy never rewrites an upload (each has a unique name), so a
 * kept one stays right.
 */
const IMAGE_CACHE_CHARS = 32 * 1024 * 1024
/** And at most this many images, shown or not. */
const IMAGE_CACHE_MAX = 256

/**
 * Loads the images a Gemini record names, as data URLs: only a file agy saved as an upload of the session being shown
 * (`<home>/brain/<session>/.user_uploaded/<file>`, after resolving links), of a type the thread shows and at most
 * MAX_IMAGE_BYTES. Anything else, or a file that is gone, is null and does not show, as an undecodable image does for
 * the other providers. A record can name any path, so this confinement is what keeps the thread from reading other files.
 * An image whose data URL would be longer than `maxChars` is not read at all (and not remembered as missing).
 */
export function geminiUploadLoader(home: string = AGY_HOME): (media: GeminiMedia, session: string, maxChars?: number) => string | null {
  const cache = new Map<string, string | null>()
  let held = 0
  /** The upload's real path when it is one of the session's own, else null. */
  const upload = (uri: string, session: string): string | null => {
    // The session folder is named under the real brain folder, so a link standing in for it cannot move the check.
    const own = join(realpathSync(geminiBrainDir(home)), session)
    const file = realpathSync(uri)
    const uploads = dirname(file)
    return basename(uploads) === UPLOADS_DIR && dirname(uploads) === own ? file : null
  }
  return (media, session, maxChars = Infinity) => {
    const key = `${session}${sep}${media.mediaType}${sep}${media.uri}`
    if (cache.has(key)) return cache.get(key) ?? null
    let url: string | null = null
    try {
      const file = upload(media.uri, session)
      const info = file ? statSync(file) : null
      if (file && info?.isFile() && info.size <= MAX_IMAGE_BYTES) {
        if (`data:${media.mediaType};base64,`.length + Math.ceil(info.size / 3) * 4 > maxChars) return null
        url = imageDataUrl(media.mediaType, readFileSync(file).toString('base64'))
      }
    } catch {
      // Not readable: null, remembered like any image that does not show.
    }
    cache.set(key, url)
    held += url?.length ?? 0
    for (const [old, kept] of cache) {
      if ((held <= IMAGE_CACHE_CHARS && cache.size <= IMAGE_CACHE_MAX) || old === key) break
      cache.delete(old)
      held -= kept?.length ?? 0
    }
    return url
  }
}

/**
 * The Gemini source: reads and opens the sessions Orbit runs on the Antigravity CLI. Sessions started outside Orbit
 * are not listed (out of v1), so nothing is watched for them either.
 */
export function geminiSource(deps: { readHistory: (nativeRef: string) => Promise<ProviderHistory | null>; home?: string }): SessionSource {
  const home = deps.home ?? AGY_HOME
  const loadImage = geminiUploadLoader(home)
  return {
    provider: 'gemini',
    list: async () => [],
    cursorCap: (listStart) => listStart,
    folders: () => [],
    readHistory: deps.readHistory,
    recordPath: (ref) => existingGeminiRecord(ref, home),
    // The session is the record's: <home>/brain/<session>/.system_generated/logs/transcript_full.jsonl.
    parseThread: (lines, path) => {
      // The session whose record this is, only when the path is exactly that record's (else no image loads).
      const named = path ? basename(dirname(dirname(dirname(path)))) : null
      const session = named && path === geminiRecordPath(named, home) ? named : null
      return parseGeminiThread(lines, session ? (media, maxChars) => loadImage(media, session, maxChars) : undefined)
    },
    // agy has no link that opens a session in an app; a terminal resumes it.
    open: (s) => ({ url: null, resume: resumeCommand({ provider: 'gemini' }, s.nativeRef) }),
  }
}
