import { lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { digestOf, MAX_ARCHIVE_BYTES, type GitHubTransport } from './github'

export const ACCEPTANCE_ROOT_PREFIX = 'orbit-plugin-acceptance-'

/** Only dedicated, owned directories immediately under the system temporary root can enable this mode. */
export function acceptancePaths(root: string) {
  const temp = realpathSync('/private/tmp')
  if (dirname(root) !== temp || !basename(root).startsWith(ACCEPTANCE_ROOT_PREFIX) ||
      !/^[a-zA-Z0-9-]+$/.test(basename(root))) throw new Error('Unsafe plugin acceptance root')
  const safeDirectory = (path: string) => {
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || realpathSync(path) !== path) {
      throw new Error('Unsafe plugin acceptance directory')
    }
    return path
  }
  safeDirectory(root)
  const marker = join(root, '.orbit-plugin-acceptance')
  const stat = lstatSync(marker)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size !== 6 || readFileSync(marker, 'utf8') !== 'orbit\n') {
    throw new Error('Missing plugin acceptance root marker')
  }
  const data = safeDirectory(join(root, 'data'))
  for (const child of readdirSync(data, { recursive: true, encoding: 'utf8' })) {
    if (lstatSync(join(data, child)).isSymbolicLink()) throw new Error('Unsafe plugin acceptance data link')
  }
  return {
    root,
    data,
    electron: safeDirectory(join(root, 'electron')),
  }
}

const REPOSITORY = 'orbit-fixture/session-shortcut'
const API = `https://api.github.com/repos/${REPOSITORY}`
const TAGS = ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v1.3.0'] as const
export const FIXTURE_RELEASE_URLS = TAGS.map((tag) => `https://github.com/${REPOSITORY}/releases/tag/${tag}`)

/** Engineering fixture responses enter at the same boundary as anonymous GitHub fetches. */
export function pluginAcceptanceTransport(root: string): GitHubTransport {
  return async (input, options) => {
    options?.signal?.throwIfAborted()
    const url = String(input)
    if (url === API) return Response.json({
      id: 101, full_name: REPOSITORY, private: false, owner: { id: 202, login: 'orbit-fixture' },
    })
    const index = TAGS.findIndex((tag, i) => url === `${API}/releases/tags/${tag}` || url === `${API}/releases/assets/${301 + i}`)
    if (index < 0) return new Response(null, { status: 404 })
    const tag = TAGS[index]!
    const archive = join(root, `${tag}.zip`)
    const stat = lstatSync(archive)
    if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) return new Response(null, { status: 400 })
    const bytes = readFileSync(archive)
    if (url.includes('/releases/assets/')) return new Response(new Uint8Array(bytes))
    return Response.json({
      id: 401 + index, tag_name: tag, html_url: FIXTURE_RELEASE_URLS[index], draft: false, prerelease: false,
      published_at: '2026-12-16T00:00:00Z',
      assets: [{ id: 301 + index, name: 'orbit-plugin.zip', state: 'uploaded', size: bytes.length, digest: `sha256:${digestOf(bytes)}` }],
    })
  }
}
