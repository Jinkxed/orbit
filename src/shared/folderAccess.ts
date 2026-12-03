import { escapeRegExp } from './text'

/**
 * Folders macOS guards under Privacy & Security > Files and Folders: an app reads them only once allowed. By the name
 * Orbit shows for each, its path under home.
 */
const GUARDED_UNDER_HOME: Readonly<Record<string, string>> = {
  '~/Desktop': 'Desktop',
  '~/Documents': 'Documents',
  '~/Downloads': 'Downloads',
}

/** The names Orbit shows for the guarded folders (`~/Documents`). */
export const GUARDED_FOLDERS: readonly string[] = Object.keys(GUARDED_UNDER_HOME)

/** The name Orbit shows for each guarded folder, by its path under home: what a path found in output is named. */
const NAME_UNDER_HOME = new Map(Object.entries(GUARDED_UNDER_HOME).map(([name, under]) => [under, name]))

/** What ends a folder's name in a tool's output: its subpath, the end of a line, or the punctuation around a path. */
const END = String.raw`(?=$|[/\s'"\x60:,;)\]\\])`

/**
 * Each line of output saying "Operation not permitted" (the text of macOS's EPERM, in any case). A nested JSON string's
 * escaped newlines (Codex's) end a line too. A match starts only at a line's start, so a line is read once.
 */
const NOT_PERMITTED_LINE = /(?:^|(?<=\\n))(?:[^\r\n\\]|\\(?!n))*?operation not permitted(?:[^\r\n\\]|\\(?!n))*/gim

/** The guarded paths written from `home` or from ~: built once per home. */
const guardedByHome = new Map<string, RegExp>()
function guardedPaths(home: string): RegExp {
  let re = guardedByHome.get(home)
  if (!re) {
    re = new RegExp(`(?:${escapeRegExp(home)}|~)/(${[...NAME_UNDER_HOME.keys()].map(escapeRegExp).join('|')})${END}`, 'g')
    guardedByHome.set(home, re)
  }
  return re
}

/** The path a guarded folder's shown name (`~/Documents`) stands for under `home`. */
export function guardedPath(name: string, home: string): string {
  return `${home}/${GUARDED_UNDER_HOME[name] ?? name}`
}

/**
 * The guarded folder `path` is in, by the name Orbit shows for it (`~/Documents`): the folder itself or anything under
 * it, under `home`. Null for any other path (`~/Documents-old`, home itself, /tmp). Compared as written out plainly
 * (`.`, `..` and repeated slashes resolved, so `~/x/../Documents` is guarded) and without case, as macOS's default volume
 * names files, so a path written in another case is still guarded. Links are not followed.
 */
export function guardedFolderOf(path: string, home: string): string | null {
  const lower = plainPath(path).toLowerCase()
  for (const [name, root] of guardedRoots(home)) {
    if (lower === root || lower.startsWith(`${root}/`)) return name
  }
  return null
}

/** The guarded folder root `path` is in (`<home>/Documents`); null for a path in none (guardedFolderOf). */
export function guardedRootOf(path: string, home: string): string | null {
  const name = guardedFolderOf(path, home)
  return name === null ? null : guardedPath(name, home)
}

/**
 * An absolute path written out plainly: `.` segments and repeated slashes dropped, `..` taking off the segment before it
 * (never past /). A relative path is left as it is. Text only, so the renderer can use it too: nothing is read.
 */
function plainPath(path: string): string {
  if (!path.startsWith('/')) return path
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '' && part !== '.') out.push(part)
  }
  return `/${out.join('/')}`
}

/** Each guarded folder's shown name and lowercased path under `home`: built once per home. */
const rootsByHome = new Map<string, [string, string][]>()
function guardedRoots(home: string): [string, string][] {
  let roots = rootsByHome.get(home)
  if (!roots) {
    roots = GUARDED_FOLDERS.map((name) => [name, plainPath(guardedPath(name, home)).toLowerCase()])
    rootsByHome.set(home, roots)
  }
  return roots
}

/**
 * The guarded folders tool outputs say macOS kept from them: each line saying "Operation not permitted" is searched for
 * a path under ~/Desktop, ~/Documents or ~/Downloads, written from `home` or from ~. Returned by the name the notice
 * shows (`~/Documents`), each once, in the order found. EPERM on any other path (iCloud Drive or a volume under
 * /Volumes included) is not named. These are candidates: "Operation not permitted" is
 * also a sandbox's refusal (Codex's workspace-write), so main names one only once it has checked that macOS keeps Orbit
 * itself out of it (macOSBlocks).
 */
export function blockedFolders(outputs: readonly string[], home: string): string[] {
  const guarded = guardedPaths(home)
  const found = new Set<string>()
  for (const output of outputs) {
    for (const [line] of output.matchAll(NOT_PERMITTED_LINE)) {
      for (const m of line.matchAll(guarded)) found.add(NAME_UNDER_HOME.get(m[1]!)!)
    }
  }
  return [...found]
}
