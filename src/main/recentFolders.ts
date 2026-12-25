import { existsSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isScratchName } from '../shared/thread'
import { type Access, mayTouch } from './backgroundAccess'
import { isInside, orbitHome } from './paths'
import { folderPage, folderRevision, refreshFolders, type RecentFolder } from './store/folderIndex'

export const RECENT_FOLDERS = 12

// Scratch and Orbit's own data directories are never user destinations.
function eligible(folder: string) {
  return !isScratchName(basename(folder)) && !isInside(orbitHome(), folder)
}

/** Directed child lookups must filter by name before consulting the filesystem, even over all history. */
export function recentFolders(db: DatabaseSync, mode: Access, limit = RECENT_FOLDERS, matches?: (folder: string) => boolean): string[] {
  refreshFolders(db)
  const out: string[] = []
  const size = matches || !Number.isFinite(limit) ? 128 : limit
  let after: RecentFolder | undefined
  while (out.length < limit) {
    const rows = folderPage(db, after, size)
    after = rows.at(-1)
    for (const { folder } of rows) {
      if (matches && !matches(folder)) continue
      if (!eligible(folder)) continue
      if (!mayTouch(mode, folder) || existsSync(folder)) out.push(folder)
      if (out.length >= limit) break
    }
    if (rows.length < size) break
  }
  return out
}

/** A protected destination stays listed unchecked. Never hold a SQLite cursor over an await. */
export async function composerFolders(db: DatabaseSync): Promise<RecentFolder[]> {
  // Reconcile once if a session moved during an access check. A busy stream must never stall Send.
  const checked = new Map<string, Promise<boolean>>()
  for (let pass = 0; ; pass++) {
    refreshFolders(db)
    const revision = folderRevision(db)
    const found = new Map<string, RecentFolder>()
    let after: RecentFolder | undefined
    while (found.size < RECENT_FOLDERS) {
      const rows = folderPage(db, after, RECENT_FOLDERS)
      after = rows.at(-1)
      const available = await Promise.all(rows.map(({ folder }) => {
        if (!eligible(folder)) return false
        if (!mayTouch('background', folder)) return true
        if (!checked.has(folder)) checked.set(folder, access(folder).then(() => true, () => false))
        return checked.get(folder)
      }))
      for (const [i, row] of rows.entries()) {
        if (available[i]) found.set(row.folder, row)
        if (found.size === RECENT_FOLDERS) break
      }
      if (rows.length < RECENT_FOLDERS) break
    }
    if (pass || revision === folderRevision(db)) return [...found.values()]
  }
}
