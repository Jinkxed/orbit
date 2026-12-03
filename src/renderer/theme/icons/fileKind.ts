import { basename } from '../../../shared/text'
import type { ToolKind } from '../../thread/toolViews'
import { HUES, ICONS } from './glyphs'
import type { IconRef, IconThemeData } from './types'

/** A theme's patterns as checked icons, sorted for lookup, built once per theme data. */
interface Compiled {
  names: Map<string, IconRef>
  folders: Map<string, IconRef>
  /** Longest first, so the most specific wins. */
  prefixes: [string, IconRef][]
  suffixes: [string, IconRef][]
  tools: Map<string, IconRef>
}

const FILE: IconRef = { icon: 'file' }

const compiled = new WeakMap<IconThemeData, Compiled>()

const byLengthDesc = (a: [string, IconRef], b: [string, IconRef]) => b[0].length - a[0].length

/** `"file-code blue"` as an icon and a hue, as written; nothing at all is the generic file icon. */
export function parseIcon(value: string | undefined): IconRef {
  const [icon, hue] = (value ?? '').trim().split(/\s+/)
  return hue ? { icon: icon || 'file', hue } : { icon: icon || 'file' }
}

/**
 * One value as an icon Orbit can draw: an unknown icon id becomes `file`, an unknown hue is dropped. Either says so in
 * the console, so a typo in a theme file shows; the rest of the theme still draws.
 */
function checkedIcon(value: string, key: string): IconRef {
  if (value.trim().split(/\s+/).length > 2) console.warn(`The icon theme's "${key}" has more than an icon and a hue: "${value}"`)
  const ref = parseIcon(value)
  const known = Object.hasOwn(ICONS, ref.icon)
  const hued = ref.hue === undefined || HUES.has(ref.hue)
  if (!known || !hued) console.warn(`The icon theme's "${key}" names an unknown ${known ? `hue "${ref.hue}"` : `icon "${ref.icon}"`}; drawing the default instead`)
  return { icon: known ? ref.icon : 'file', ...(hued && ref.hue ? { hue: ref.hue } : {}) }
}

function compile(data: IconThemeData): Compiled {
  const c: Compiled = { names: new Map(), folders: new Map(), prefixes: [], suffixes: [], tools: new Map() }
  for (const [rawKey, value] of Object.entries(data)) {
    const key = rawKey.toLowerCase()
    const ref = checkedIcon(value, rawKey)
    if (key.startsWith('tool:')) c.tools.set(key.slice(5), ref)
    else if (key.endsWith('/')) c.folders.set(key.slice(0, -1), ref)
    else if (key.startsWith('*')) c.suffixes.push([key.slice(1), ref])
    else if (key.endsWith('*')) c.prefixes.push([key.slice(0, -1), ref])
    else c.names.set(key, ref)
  }
  c.prefixes.sort(byLengthDesc)
  c.suffixes.sort(byLengthDesc)
  return c
}

const compiledOf = (data: IconThemeData): Compiled => {
  let c = compiled.get(data)
  if (!c) compiled.set(data, (c = compile(data)))
  return c
}

/**
 * The icon `data` gives the path. A trailing slash makes a folder: its name, else `*` + `/`. A file: its whole name,
 * the longest matching prefix, the longest matching suffix (`*` matches every file). Case does not matter; either
 * slash separates segments.
 */
export function iconFor(path: string, data: IconThemeData): IconRef {
  const c = compiledOf(data)
  const trimmed = path.trim()
  const folder = trimmed.replace(/[\\/]+$/, '')
  if (folder !== trimmed) return c.folders.get(basename(folder).toLowerCase()) ?? c.folders.get('*') ?? FILE
  const name = basename(trimmed).toLowerCase()
  return (
    c.names.get(name) ??
    c.prefixes.find(([p]) => name.startsWith(p))?.[1] ??
    // A suffix needs a name before it: `.ts` alone is no TypeScript file.
    c.suffixes.find(([s]) => name.endsWith(s) && name.length > s.length)?.[1] ??
    FILE
  )
}

/** The icon `data` gives a tool call by what it did. */
export const toolIconFor = (kind: ToolKind, data: IconThemeData): IconRef => compiledOf(data).tools.get(kind) ?? FILE
