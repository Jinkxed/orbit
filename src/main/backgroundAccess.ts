/**
 * Which paths work Orbit does on its own (the board's lists, git progress, the composer's recent folders) may touch on
 * disk: FolderGrants once the launch sets it, so a guarded folder (~/Documents and the like) is left alone until Chad's
 * own session or thread view got into it. Every path until then (tests, and before the launch).
 */
let allowed: (path: string) => boolean = () => true
let allAllowed: () => boolean = () => true
let heldBack: () => readonly string[] = () => []

/**
 * Sets which paths background work may touch (the launch, and tests): `may` per path; `all` whether it may touch every
 * path (every guarded folder granted), so work that would look further to answer `may` need not; and `roots`, the
 * guarded folder roots it may not touch yet, for work that walks a whole tree (mayTouchTree).
 */
export function setBackgroundAccess(
  may: (path: string) => boolean,
  all: () => boolean = () => false,
  roots: () => readonly string[] = () => [],
): void {
  allowed = may
  allAllowed = all
  heldBack = roots
}

/** Whether background work may touch `path` on disk. */
export function mayTouchInBackground(path: string): boolean {
  return allowed(path)
}

/** Whether background work may touch every path: no guarded folder is still held back. */
export function mayTouchEverything(): boolean {
  return allAllowed()
}

/** The guarded roots under `path` background work may not touch yet: a folder above one (home) holds it. */
export function heldBackUnder(path: string): string[] {
  const above = `${path.replace(/\/+$/, '').toLowerCase()}/`
  return heldBack().filter((root) => root.toLowerCase().startsWith(above))
}

/**
 * Whether background work may touch `path` and everything under it: a folder above a guarded root not granted yet (home,
 * a repository rooted at ~) holds that root, and a walk of it (git status) would go in.
 */
export function mayTouchTree(path: string): boolean {
  return mayTouchInBackground(path) && heldBackUnder(path).length === 0
}

/**
 * Who a read of the disk is for: `background` (work Orbit does on its own, gated by mayTouchInBackground) or `user`
 * (something Chad did, which reads the disk as it is: a guarded folder macOS has not allowed yet prompts then).
 */
export type Access = 'background' | 'user'

/** Whether a read for `access` may touch `path`. */
export const mayTouch = (access: Access, path: string): boolean => access === 'user' || mayTouchInBackground(path)
