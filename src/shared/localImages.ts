import { LINE_SUFFIX, linkKind } from './urls'

/**
 * Local image files an agent makes or looks at (a render, a screenshot), shown in its thread: the types Chromium draws
 * in an `<img>`, by extension. An SVG in an `<img>` runs no script, so it is one of them.
 */
export const LOCAL_IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

/** The image type a file name's extension names, or null for any other name. */
export function localImageType(name: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]!.toLowerCase()
  // Own keys only: `a.constructor` must not find Object.prototype's.
  return ext && Object.hasOwn(LOCAL_IMAGE_TYPES, ext) ? LOCAL_IMAGE_TYPES[ext]! : null
}

/**
 * Whether a link's href names a local image file (linkKind's `file` or `relative`, ending in an image extension past
 * any line, query or fragment). A web image is never one: loading it would tell its host the thread was read, and an
 * agent steered by injected text could put data in its URL.
 */
export function isLocalImageHref(href: string): boolean {
  const kind = linkKind(href)
  if (kind !== 'file' && kind !== 'relative') return false
  return localImageType(href.trim().replace(/[?#].*$/, '').replace(LINE_SUFFIX, '')) !== null
}

/** A local image a thread shows: the link as the agent wrote it, and the folder a relative one is in. */
export interface LocalImageRef {
  href: string
  folder: string | null
  /**
   * The words an embedded image (`![alt](src)`) gives up to its thumbnail: when the thumbnail cannot show, they show
   * as a link to the file instead, so the message never loses its only way to it.
   */
  label?: string
}

/**
 * The local image an href names, as a thread shows it, or null when it names none main would serve: a local image
 * (isLocalImageHref), relative only when there is a folder to find it in, as a click on it resolves it.
 */
export function localImageRef(href: string, folder: string | null): LocalImageRef | null {
  if (!isLocalImageHref(href) || (linkKind(href) === 'relative' && folder === null)) return null
  return { href, folder }
}

/** One image's identity in a row or the viewer: its link and its folder. */
export const imageKey = (image: LocalImageRef): string => `${image.folder ?? ''}\0${image.href}`

/** Where a bare path ends: the end, a space or closing bracket, or sentence punctuation that is itself followed by one. */
const PATH_END = String.raw`(?=$|[\s)\]>"']|[.,;:!?](?=$|[\s)\]>"']))`

/**
 * A path as an agent writes one in plain text (a question, an option), each taken whole: a code span's text (`` `My
 * Renders/a.png` ``, spaces and all), a Markdown link's target, or a bare path (absolute, `~/`, `./` or relative)
 * ending in an extension LOCAL_IMAGE_TYPES knows, where a `.` that continues the name (`a.png.txt`) is no end.
 */
const PATH_IN_TEXT = new RegExp(
  // A code span; a link target, `<bracketed>` (spaces allowed) as Markdown writes one, or bare, then a title only after
  // a space, so target and title never take the same characters (an unclosed link fails in one pass); a bare path.
  String.raw`\x60([^\x60\n]+)\x60|\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s[^)\n]*)?\)|(?<=^|[\s(\[<"'])((?:file://)?[^\s()[\]<>"'\x60]+\.(?:${Object.keys(LOCAL_IMAGE_TYPES).join('|')}))` +
    PATH_END,
  'gi',
)

/** The local images plain text names (PATH_IN_TEXT), in order, that main would serve (localImageRef). */
export function imagesInText(texts: (string | null | undefined)[], folder: string | null): LocalImageRef[] {
  return texts.flatMap((text) =>
    [...(text ?? '').matchAll(PATH_IN_TEXT)].flatMap((m) => localImageRef((m[1] ?? m[2] ?? m[3] ?? m[4]!).trim(), folder) ?? []),
  )
}

/** The scheme main serves local images on (main/localImages.ts); the renderer's CSP allows it for images alone. */
export const LOCAL_IMAGE_SCHEME = 'orbit-file'
const HOST = 'image'

/**
 * The URL an `<img>` loads a local image from: the link as the agent wrote it and the folder a relative one is in.
 * Main resolves both as a click on the link does (fileLinks.resolveFileHref), so a thumbnail always shows the file the
 * link opens.
 */
export function localImageUrl(href: string, folder: string | null): string {
  const q = new URLSearchParams({ href })
  if (folder) q.set('folder', folder)
  return `${LOCAL_IMAGE_SCHEME}://${HOST}/?${q.toString()}`
}

/** The link and folder a local image URL names (localImageUrl), or null for any other URL. */
export function requestedLocalImage(url: string): { href: string; folder: string | null } | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== `${LOCAL_IMAGE_SCHEME}:` || u.host !== HOST || u.pathname !== '/' || u.hash) return null
  const href = u.searchParams.get('href')
  if (!href || !isLocalImageHref(href)) return null
  return { href, folder: u.searchParams.get('folder') }
}
