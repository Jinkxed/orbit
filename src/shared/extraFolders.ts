import { isStrings } from './guards'

/** The most extra folders a session (or the Tasks list, or a task group) carries beside its main folder. */
export const EXTRA_FOLDERS_MAX = 8

/** The refusal for a saved extra folder that is missing or no longer a folder; `shown` is its path written from ~. */
export const extraFolderGone = (shown: string): string => `Extra folder ${shown} is gone: remove it to send`

/** Why a session whose saved extra folders do not read refuses a send: they are not read as none. */
export const RUN_FOLDERS_DAMAGED = "This session's saved extra folders could not be read: set its extra folders again to send"

/** Why a task group whose own saved extra folders do not read waits to send: they are not read as none. */
export const GROUP_FOLDERS_DAMAGED = "This group's saved extra folders could not be read: set its extra folders again to send"

/** Why a list that starts on the Tasks default extra folders waits: the defaults did not read (`error` says why). */
export const defaultsReadFailed = (error: string): string => `Could not read the default extra folders: ${error}`

/** Why the dot takes no extra folders: it runs nothing on this Mac. */
export const FOLDERS_NOT_LOCAL = 'This agent runs no folders on this Mac'

/** Whether two extra-folder lists hold the same folders, in any order; a list naming one twice is never the same. */
export function sameFolders(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const held = new Set(b)
  return held.size === b.length && new Set(a).size === a.length && a.every((f) => held.has(f))
}

/** A value from the renderer or a request as an extra-folders list; throws when it is not a list of paths. */
export function folderList(v: unknown): string[] {
  if (!isStrings(v)) throw new Error('Extra folders must be a list of folder paths')
  return v
}

/** An extra-folders list as it is stored (a session's, a task group's, the Tasks defaults): JSON text. */
export const folderListJson = (folders: readonly string[]): string => JSON.stringify(folders)

/**
 * A stored extra-folders list (folderListJson; null for none) as the list; null when the value is not one, never read as
 * none: a list read short would take folders away unseen.
 */
export function readFolderList(json: string | null): string[] | null {
  if (json === null) return []
  try {
    const list: unknown = JSON.parse(json)
    return isStrings(list) ? list : null
  } catch {
    return null
  }
}

/** readFolderList that throws `damaged` for a value that is not a list. */
export function parseFolderList(json: string | null, damaged: string): string[] {
  const list = readFolderList(json)
  if (list === null) throw new Error(damaged)
  return list
}
