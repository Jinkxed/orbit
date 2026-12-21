import { readFile, realpath, stat } from 'node:fs/promises'
import { errorMessage } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { writeFileAtomic } from '../fsAtomic'
import { isMissing } from '../fsErrors'

/**
 * A provider's JSON hooks file (Claude's settings.json, Codex's hooks.json): any keys, with `hooks` an object whose
 * events hold arrays of `{ matcher?, hooks: [{ type, command, ... }] }` entries. Orbit finds its own entries by a tag
 * (a shell comment) in their command and touches nothing else.
 */
export type HooksFile = Record<string, unknown> & { hooks?: Record<string, unknown> }

/** Paths already logged as unreadable, so a file that stays broken is reported once per launch. */
const loggedUnreadable = new Set<string>()

/** Whether a hook entry is Orbit's, by the tag in one of its commands. */
export const hasTag = (entry: unknown, tag: string): boolean =>
  isRecord(entry) &&
  Array.isArray(entry['hooks']) &&
  entry['hooks'].some((h) => isRecord(h) && typeof h['command'] === 'string' && h['command'].includes(tag))

/**
 * The file as an object: {} when missing, null when it does not parse or its hooks are not the shape the provider
 * uses (an object whose `events` are arrays where present). Null is logged once per path.
 */
export async function readHooksFile(path: string, events: readonly string[]): Promise<HooksFile | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    if (isMissing(err)) return {}
    return unreadable(path, errorMessage(err))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return unreadable(path, errorMessage(err))
  }
  if (!isRecord(parsed)) return unreadable(path, 'not a JSON object')
  const hooks = parsed['hooks']
  if (hooks !== undefined && (!isRecord(hooks) || events.some((e) => hooks[e] !== undefined && !Array.isArray(hooks[e])))) {
    return unreadable(path, 'hooks are not the shape the provider uses')
  }
  return parsed as HooksFile
}

function unreadable(path: string, why: string): null {
  if (!loggedUnreadable.has(path)) {
    loggedUnreadable.add(path)
    console.warn(`[orbit] not changing ${path}, it could not be read: ${why}`)
  }
  return null
}

/** The entries of one event (a read file's events are arrays or absent). */
export const entriesOf = (file: HooksFile, event: string): unknown[] => (file.hooks?.[event] as unknown[] | undefined) ?? []

/**
 * Makes `entry` the one entry tagged `tag` in `event`, after every other entry (null: removes tagged entries).
 * Every other entry is kept as it was. Returns whether the file changed; an unchanged event is not touched.
 */
export function setTagged(file: HooksFile, event: string, tag: string, entry: unknown): boolean {
  const list = entriesOf(file, event)
  if (entry === null && !list.some((e) => hasTag(e, tag))) return false
  const kept = list.filter((e) => !hasTag(e, tag))
  const next = entry === null ? kept : [...kept, entry]
  if (JSON.stringify(next) === JSON.stringify(list)) return false
  file.hooks = { ...file.hooks, [event]: next }
  return true
}

/**
 * Writes the file atomically in 2-space JSON, keeping the mode its owner gave it; a file Orbit creates is owner-only
 * (0600), since it holds the commands every session of the provider runs. A symlinked file (a dotfiles repo) is written
 * at its target, so the link stays a link.
 */
export async function writeHooksFile(path: string, file: HooksFile): Promise<void> {
  let target = path
  let mode = 0o600
  try {
    target = await realpath(path)
    mode = (await stat(target)).mode & 0o777
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  await writeFileAtomic(target, `${JSON.stringify(file, null, 2)}\n`, mode)
}
