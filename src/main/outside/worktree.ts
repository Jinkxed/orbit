import { basename, join } from 'node:path'
import { homeRelative } from '../../shared/outside'
import type { Worktree } from '../../shared/types'
import { type Access, mayTouch } from '../backgroundAccess'
import { exists } from '../fsErrors'
import { gitPointerOf } from '../git/pointer'
import { codexHome } from '../providers/codex/lockdown'

/** Claude Code's worktrees: `<repo>/.claude/worktrees/<name>`, read from the path alone. */
const CLAUDE_WORKTREE = /^(.*\/\.claude\/worktrees\/([^/]+))(?:\/|$)/

/**
 * A worktree in a layout the agents use, read from the path alone so one removed after its merge still shows: Claude
 * Code's `<repo>/.claude/worktrees/<name>` and the Codex app's `<codex home>/worktrees/<name>/<repo>`.
 */
export function worktreeByConvention(folder: string): Worktree | null {
  const m = CLAUDE_WORKTREE.exec(folder)
  if (m) return { name: m[2]!, path: m[1]! }
  const codex = `${join(codexHome(), 'worktrees')}/`
  if (!folder.startsWith(codex)) return null
  const [name, repo] = folder.slice(codex.length).split('/')
  return name && repo ? { name, path: `${codex}${name}/${repo}` } : null
}

/**
 * The linked git worktree a folder is in (`tree`), or null when it is in none (a main checkout, no repo, or a folder
 * gone that no convention names). A path in a known worktree layout reads as one without touching the disk; any other
 * folder is one when the nearest `.git` above it is a file pointing into a repository's `.git/worktrees` (gitPointerOf,
 * remembered per folder). For `background` work a folder it may not touch (mayTouchInBackground: a guarded folder Orbit
 * holds no grant for yet) is in none for now, and is read once it may be. `reached` is true when the disk answered for
 * the folder (now, or remembered from before) with nothing refused, so a `user` caller can record the folder's grant; a
 * refused read is in no worktree. `unchecked` when the folder was not read because `access` may not touch it: in no
 * worktree as far as this read knows, not one found to be in none.
 *
 * The board's lists call this before the terminal's environment is in, when a CODEX_HOME set only in the shell profile
 * is not known yet: a folder under it is then read by `.git` (named by its folder, or none when it is gone). The path
 * layouts are checked on every call, ahead of the `.git` answers kept per folder, so that early answer is never the
 * one kept: the next call after the environment is in names it by its path.
 */
export function worktreeOf(folder: string, access: Access): { tree: Worktree | null; reached: boolean; unchecked?: true } {
  const known = worktreeByConvention(folder)
  if (known) return { tree: known, reached: false }
  if (!mayTouch(access, folder)) return { tree: null, reached: false, unchecked: true }
  const read = gitPointerOf(folder)
  if (read.refused) return { tree: null, reached: false }
  const { pointer } = read
  return { tree: pointer?.linked ? { name: basename(pointer.root), path: pointer.root } : null, reached: true }
}

/**
 * Where a board row or thread's session works: the folder it started in shown from ~ (null when its record names
 * none), its extra folders (`extra`, shown from ~ too) and the git worktree the folder it works in now (`at`: a
 * worktree it moved into, else that same folder) is in (worktreeOf, for `access`), its path shown from ~ too; no
 * worktree key outside one. `worktreeUnchecked` when the folder could not be read to tell (worktreeOf's
 * `unchecked`): marking its card done asks main with Chad's own access.
 */
export function folderFields(
  folder: string | null,
  home: string,
  access: Access,
  at: string | null,
  /** The folders it works in beside `folder`, absolute; shown from ~ like it. */
  extra: readonly string[] = [],
): { folder: string | null; extraFolders: string[]; worktree?: Worktree; worktreeUnchecked?: true } {
  if (!folder) return { folder: null, extraFolders: [] }
  const { tree, unchecked } = worktreeOf(at ?? folder, access)
  return {
    folder: homeRelative(folder, home),
    extraFolders: extra.map((f) => homeRelative(f, home)),
    ...(tree ? { worktree: { ...tree, path: homeRelative(tree.path, home) } } : {}),
    ...(unchecked ? { worktreeUnchecked: true as const } : {}),
  }
}

/**
 * `{ workFolder }` for a thread: where its session works now (`at`, as folderFields takes it), from ~, when that is not
 * `folder`, the one it started in, and is still there for `access` to see. Its relative paths (images, file links)
 * resolve there. A worktree removed since (shipped while the session still stood in it) gives none: what it merged is
 * in `folder` now. One `access` may not touch gives none too, until it may.
 */
export async function workFolderField(folder: string | null, at: string | null, home: string, access: Access): Promise<{ workFolder?: string }> {
  if (!folder || !at || at === folder || !mayTouch(access, at)) return {}
  return (await exists(at)) ? { workFolder: homeRelative(at, home) } : {}
}
