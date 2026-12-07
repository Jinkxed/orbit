/**
 * Watching named files through their folders, so a file that is replaced, or not there yet, is still seen: the Agents
 * tab's stores (app.ts) and Orbit's Codex server log (codex/remoteControl.ts). Electron-free.
 */
import { watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import { errorMessage } from '../shared/errors'

/** A folder watch: calls back with the changed file's name (null when the platform does not say). */
export type WatchFolder = (folder: string, onEvent: (name: string | null) => void) => Pick<FSWatcher, 'close' | 'on'>

const watchFolder: WatchFolder = (folder, onEvent) =>
  watch(folder, { persistent: false }, (_event, name) => onEvent(name === null ? null : name.toString()))

/**
 * Calls `onChange` on each write to one of `paths` (a store and its SQLite -wal, say); the caller collects a burst.
 * Watches each path's folder, not recursively, and counts only those file names, so the store's other files (its -shm,
 * which a reader's own open touches) never count. A folder that does not exist is not watched (the provider is not
 * installed, the log not written yet). Returns what stops every watch; nothing is told after it. `watch` is for tests.
 */
export function watchFiles(paths: string[], onChange: () => void, watch: WatchFolder = watchFolder): () => void {
  let closed = false
  const byFolder = new Map<string, Set<string>>()
  for (const path of paths) {
    const names = byFolder.get(dirname(path)) ?? new Set<string>()
    names.add(basename(path))
    byFolder.set(dirname(path), names)
  }
  const watchers: Pick<FSWatcher, 'close'>[] = []
  for (const [folder, names] of byFolder) {
    try {
      const watcher = watch(folder, (name) => {
        // No name (a platform that does not say which file) counts: a missed change would leave its reader stale.
        if (!closed && (name === null || names.has(name))) onChange()
      })
      watcher.on('error', (err: unknown) => console.warn(`[orbit] watching ${folder} stopped: ${errorMessage(err)}`))
      watchers.push(watcher)
    } catch {
      // The folder does not exist: nothing there to read yet.
    }
  }
  return () => {
    closed = true
    for (const watcher of watchers) watcher.close()
  }
}
