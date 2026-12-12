import { readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isMissing } from '../fsErrors'
import { isInside } from '../paths'

/** Where a folder's repository keeps its data, read from the nearest `.git` at or above the folder. */
export interface GitPointer {
  /** The folder that `.git` is in: the checkout's root. */
  root: string
  /** The checkout's own git dir: the `.git` folder, or where a `.git` file points (`gitdir:`). */
  gitDir: string
  /** The repository's shared git dir: `<common>` for a linked worktree's `<common>/worktrees/<name>`, else gitDir. */
  commonDir: string
  /** Whether the checkout is a linked worktree; a submodule's `.git` points into `.git/modules` and is not one. */
  linked: boolean
}

/** A `.git` file's pointer to its git dir; a linked worktree's git dir is `<common>/worktrees/<name>`. */
const GITDIR_LINE = /^gitdir:\s*(.+?)\s*$/m
const WORKTREE_GITDIR = /^(.*)\/worktrees\/[^/]+\/?$/

/** gitPointerOf's answers per folder: where a folder's repository keeps its data does not change while it exists. */
const pointers = new Map<string, GitPointer | null>()

type PointerRead = { refused: true } | { refused: false; pointer: GitPointer | null }

/**
 * readGitPointer, remembered per folder: an answer is kept, a refusal is not. For the lists (a worktree badge), which
 * read it synchronously; the git progress gate reads afresh off the main thread (readGitPointerAsync), since a folder
 * first read before its `.git` was written (a worktree being made) keeps that first answer here.
 */
export function gitPointerOf(folder: string): PointerRead {
  const known = pointers.get(folder)
  if (known !== undefined) return { refused: false, pointer: known }
  const read = readGitPointer(folder)
  if (!read.refused) pointers.set(folder, read.pointer)
  return read
}

/** Forgets what gitPointerOf remembered for `tree` and the folders in it: a worktree just removed is read afresh. */
export function forgetGitPointersIn(tree: string): void {
  for (const folder of pointers.keys()) if (isInside(tree, folder)) pointers.delete(folder)
}

/**
 * Where `folder`'s repository keeps its data, without git: the nearest `.git` at or above the folder, followed when it
 * is a file. Null when no `.git` is above it, or one names no git dir. `refused` when a `.git` could not be read (EPERM
 * included): a parent's answer would not be this folder's. Only the folder, its parents and that `.git` are read.
 */
export function readGitPointer(folder: string): PointerRead {
  for (let dir = folder; ; dir = dirname(dir)) {
    const git = join(dir, '.git')
    try {
      return found(dir, statSync(git).isDirectory() ? null : readFileSync(git, 'utf8'))
    } catch (err) {
      if (!isMissing(err)) return { refused: true }
      if (dirname(dir) === dir) return { refused: false, pointer: null }
    }
  }
}

/**
 * readGitPointer off the main thread, read afresh every time: for work that runs over and over (git progress), where a
 * stalled volume must never hold the app, and a `.git` written since must be seen.
 */
export async function readGitPointerAsync(folder: string): Promise<PointerRead> {
  for (let dir = folder; ; dir = dirname(dir)) {
    const git = join(dir, '.git')
    try {
      return found(dir, (await stat(git)).isDirectory() ? null : await readFile(git, 'utf8'))
    } catch (err) {
      if (!isMissing(err)) return { refused: true }
      if (dirname(dir) === dir) return { refused: false, pointer: null }
    }
  }
}

/** The pointer a `.git` in `dir` gives: a `.git` folder (`file` null), or a `.git` file's text. */
function found(dir: string, file: string | null): PointerRead {
  const git = join(dir, '.git')
  if (file === null) return { refused: false, pointer: { root: dir, gitDir: git, commonDir: git, linked: false } }
  const to = GITDIR_LINE.exec(file)?.[1]
  const gitDir = to ? resolve(dir, to) : null
  const common = gitDir ? WORKTREE_GITDIR.exec(gitDir)?.[1] : undefined
  return { refused: false, pointer: gitDir ? { root: dir, gitDir, commonDir: common ?? gitDir, linked: common !== undefined } : null }
}

/**
 * The object stores the object store `objects` (a common dir's `objects`) borrows from (`info/alternates`, as `git clone
 * --shared` writes), each resolved; none when it has no such file. git reads them on every status.
 */
export async function alternatesOf(objects: string): Promise<string[]> {
  try {
    const text = await readFile(join(objects, 'info', 'alternates'), 'utf8')
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => resolve(objects, line))
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}
