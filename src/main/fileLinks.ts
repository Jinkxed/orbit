import { extname, isAbsolute, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandHome } from '../shared/outside'
import { LINE_SUFFIX, linkKind } from '../shared/urls'

/**
 * File types a click opens in their default app: documents, media and source code, none of which macOS runs on
 * opening. Anything else (an app, a script, an installer, a type Orbit does not know) is revealed in Finder instead,
 * because the link comes from an agent's message, which injected text can steer.
 */
const OPENS = new Set(
  (
    'md markdown mdx txt text rtf log csv tsv json jsonl ndjson yaml yml toml xml ini ' +
    'html htm css scss less ts tsx mts cts js jsx mjs cjs sql go rs swift kt java c h cc cpp hpp m mm cs php lua ' +
    'dart vue svelte astro graphql gql proto diff patch ipynb ' +
    'pdf png jpg jpeg gif webp svg avif heic tiff bmp ico mp4 mov m4v webm mp3 wav m4a aac flac ' +
    'docx doc xlsx xls pptx ppt key pages numbers odt ods odp epub'
  ).split(' '),
)
/**
 * Folders a click opens: a plain one (no extension) in Finder, and a document macOS saved as a package in its app. Any
 * other folder with an extension may be a bundle macOS runs or installs (an app, a plug-in), so it is revealed.
 */
const OPEN_PACKAGES = new Set(['key', 'pages', 'numbers', 'rtfd'])

/**
 * The absolute file path a Markdown link in an agent's message names, or null when it names none (linkKind): a `file:`
 * URL, an absolute or `~/` path, or a path relative to the message's folder (`~/work/app` as the thread names it). The
 * line an agent points at (`#L12`, `:12:5`) is dropped; the file opens at its top.
 */
export function resolveFileHref(href: unknown, folder: unknown, home: string): string | null {
  if (typeof href !== 'string' || href.includes('\0')) return null
  const kind = linkKind(href)
  if (kind !== 'file' && kind !== 'relative') return null
  let path = href.trim()
  if (/^file:/i.test(path)) {
    try {
      // linkKind has already refused a file on another host.
      path = fileURLToPath(new URL(path))
    } catch {
      return null
    }
  } else {
    path = path.replace(/[?#].*$/, '')
    try {
      path = decodeURIComponent(path)
    } catch {
      // A literal % in the name: the path as written.
    }
  }
  path = expandHome(path.replace(LINE_SUFFIX, ''), home)
  if (isAbsolute(path)) return normalize(path)
  const base = typeof folder === 'string' ? expandHome(folder, home) : ''
  return isAbsolute(base) ? resolve(base, path) : null
}

export interface LinkDeps {
  home: string
  /** fs.promises.realpath: the path with every symlink resolved. */
  realpath: (path: string) => Promise<string>
  stat: (path: string) => Promise<{ isDirectory(): boolean }>
  /** shell.openPath: resolves to an error message, empty when it opened. */
  openPath: (path: string) => Promise<string>
  /** shell.showItemInFolder. */
  reveal: (path: string) => void
  /** openExternalUrl: a web link in the default browser. */
  openWeb: (url: string) => Promise<void>
  /** Shows the session an orbit:// link names in Orbit (DeepLinks.follow); throws why when Orbit lists none. */
  openSession: (url: string) => void
}

/**
 * Opens a link in an agent's message: a web link in the browser, a session's orbit:// link in Orbit, a document or source file in its default app, a plain
 * folder in Finder, and anything that could run on opening (an app or other bundle, an executable, an unknown type)
 * revealed in Finder rather than opened.
 */
export async function openLink(href: unknown, folder: unknown, deps: LinkDeps): Promise<void> {
  if (typeof href === 'string') {
    const kind = linkKind(href)
    if (kind === 'web') return deps.openWeb(href)
    if (kind === 'session' || kind === 'orbit-object') return deps.openSession(href)
  }
  // The real file decides: a `notes.md` symlink to an app or script is that app or script, which macOS would open.
  const { real, info } = await realFile(href, folder, deps)
  const ext = extname(real).slice(1).toLowerCase()
  // macOS picks a file's handler by its type, never its execute bit, so the type alone decides.
  const opens = info.isDirectory() ? ext === '' || OPEN_PACKAGES.has(ext) : OPENS.has(ext)
  if (!opens) {
    deps.reveal(real)
    return
  }
  const failed = await deps.openPath(real)
  if (failed) throw new Error(failed)
}

/**
 * Shows the file a link in an agent's message names in Finder, selected, whatever its type: the real file behind any
 * symlink, as openLink judges it. Rejects with why when the link names no file or nothing is there.
 */
export async function revealLink(href: unknown, folder: unknown, deps: Pick<LinkDeps, 'home' | 'realpath' | 'stat' | 'reveal'>): Promise<void> {
  deps.reveal((await realFile(href, folder, deps)).real)
}

/** The real path (every symlink resolved) of the file a link names, and what it is; rejects with why when there is none. */
async function realFile(
  href: unknown,
  folder: unknown,
  deps: Pick<LinkDeps, 'home' | 'realpath' | 'stat'>,
): Promise<{ real: string; info: { isDirectory(): boolean } }> {
  const path = resolveFileHref(href, folder, deps.home)
  // A relative link outside a session's thread has no folder to resolve against.
  if (!path) throw new Error(`Orbit cannot tell which file ${String(href)} is`)
  const real = await deps.realpath(path).catch(() => null)
  const info = real && (await deps.stat(real).catch(() => null))
  if (!real || !info) throw new Error(`No file at ${path}`)
  return { real, info }
}
