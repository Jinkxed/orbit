import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { isInside } from './paths'

/**
 * Orbit's own scheme, from which the packaged app loads its page: a standard, secure origin of its own, where a page on
 * file: would share its origin with any local HTML file. It is not the orbit:// link scheme, which only opens sessions.
 */
export const APP_SCHEME = 'orbit-app'
export const APP_ORIGIN = `${APP_SCHEME}://orbit`
/** The URL the packaged window loads, and so the page every check that trusts a page compares with. */
export const APP_PAGE_URL = `${APP_ORIGIN}/index.html`

/** The types of the files the built page loads. Any other file is not served. */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

/**
 * The path, relative to the renderer folder and split into names, that `url` asks Orbit's scheme for; null when it is
 * no URL of Orbit's origin, or a name in its path, decoded, could name anything but a file inside that folder: a
 * dot segment, an empty name, a separator (escaped or a backslash), a control character, or an escape that does not
 * decode. The origin's root is the page.
 */
export function requestedAppPath(url: string): string[] | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  // Node's URL gives a scheme it does not know an opaque origin, so the scheme and host are compared as written.
  if (`${parsed.protocol}//${parsed.host}` !== APP_ORIGIN || parsed.username || parsed.password) return null
  if (parsed.pathname === '/' || parsed.pathname === '') return ['index.html']
  const names: string[] = []
  for (const part of parsed.pathname.slice(1).split('/')) {
    let name: string
    try {
      name = decodeURIComponent(part)
    } catch {
      return null
    }
    if (!name || name === '.' || name === '..' || /[/\\\u0000-\u001f]/.test(name)) return null
    names.push(name)
  }
  return names
}

/**
 * The real path of the file of `root` (the built renderer folder) that `url` asks for, and its type; null when the URL
 * asks for nothing there (requestedAppPath), the file is missing, is not a regular file, has a type the renderer never
 * ships, or resolves, through a symlink anywhere on its path, to somewhere outside the folder.
 */
export async function appFile(root: string, url: string): Promise<{ path: string; type: string } | null> {
  const names = requestedAppPath(url)
  const type = names && TYPES[extname(names[names.length - 1]!).toLowerCase()]
  if (!names || !type) return null
  try {
    const [realRoot, real] = await Promise.all([realpath(root), realpath(join(root, ...names))])
    return isInside(realRoot, real) && (await stat(real)).isFile() ? { path: real, type } : null
  } catch {
    return null
  }
}

const notFound = (): Response => new Response(null, { status: 404 })

/**
 * The handler for Orbit's scheme: the file of `root` a GET or HEAD asks for (appFile), else 404. Nothing outside that
 * folder is ever read.
 */
export function serveAppScheme(root: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    const file = await appFile(root, request.url)
    if (!file) return notFound()
    const headers = { 'Content-Type': file.type, 'X-Content-Type-Options': 'nosniff' }
    if (request.method === 'HEAD') return new Response(null, { headers })
    try {
      const data = await readFile(file.path)
      return new Response(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { headers })
    } catch {
      return notFound()
    }
  }
}
