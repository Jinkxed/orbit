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
