import type { DatabaseSync } from 'node:sqlite'
import { hasTable, stmt, transaction } from './sqlite'

/** A dirty folder has no activity yet. Only the first change between reads needs to invalidate it.
 * Keep the index in the same transaction as the sessions, including imports, takeovers and rollbacks. */
export function installFolderIndex(db: DatabaseSync): void {
  if (hasTable(db, 'recent_folders')) return
  transaction(db, () => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_run_activity ON runs(folder, coalesce(last_event_at, started_at, 0) DESC);
      CREATE INDEX IF NOT EXISTS idx_external_activity ON external_sessions(folder, last_activity_at DESC);
      CREATE INDEX IF NOT EXISTS idx_external_unfiled_activity ON external_sessions(folder, last_activity_at DESC) WHERE run_id IS NULL;
      CREATE TABLE recent_folders (
        revision INTEGER PRIMARY KEY AUTOINCREMENT, folder TEXT UNIQUE NOT NULL, activity INTEGER
      );
      CREATE INDEX recent_activity ON recent_folders(activity DESC, folder);
      INSERT INTO recent_folders(folder, activity)
        SELECT folder, max(at) FROM (
          SELECT folder, coalesce(last_event_at, started_at, 0) AS at FROM runs
          UNION ALL SELECT folder, last_activity_at FROM external_sessions
        ) WHERE folder LIKE '/%' GROUP BY folder;
    `)
    function invalidate(row: 'old' | 'new') {
      return `
        DELETE FROM recent_folders WHERE folder = ${row}.folder AND activity IS NOT NULL;
        INSERT INTO recent_folders(folder) SELECT ${row}.folder
          WHERE ${row}.folder LIKE '/%' AND NOT EXISTS (SELECT 1 FROM recent_folders WHERE folder = ${row}.folder);`
    }
    for (const [table, fields] of [
      ['runs', ['folder', 'last_event_at', 'started_at', 'title', 'generated_title', 'instruction']],
      ['external_sessions', ['folder', 'last_activity_at', 'title', 'first_message', 'run_id']],
    ] as const) {
      db.exec(`
        CREATE TRIGGER recent_${table}_add AFTER INSERT ON ${table} BEGIN ${invalidate('new')} END;
        CREATE TRIGGER recent_${table}_remove AFTER DELETE ON ${table} BEGIN ${invalidate('old')} END;
        CREATE TRIGGER recent_${table}_edit AFTER UPDATE OF ${fields.join(',')} ON ${table}
          WHEN ${fields.map(col => `old.${col} IS NOT new.${col}`).join(' OR ')}
          BEGIN ${invalidate('new')} END;
        CREATE TRIGGER recent_${table}_move AFTER UPDATE OF folder ON ${table}
          WHEN old.folder IS NOT new.folder BEGIN ${invalidate('old')} END;
      `)
    }
  })
}

export interface RecentFolder { folder: string; revision: number; activity: number }

/** Read just the two newest timestamps for each affected folder. An empty folder disappears. */
export function refreshFolders(db: DatabaseSync): void {
  if (!stmt(db, 'SELECT 1 FROM recent_folders WHERE activity IS NULL LIMIT 1').get()) return
  transaction(db, () => {
    stmt(db, `UPDATE recent_folders AS f SET activity = (
      SELECT coalesce(last_event_at, started_at, 0) AS at FROM runs WHERE folder = f.folder
      UNION ALL SELECT last_activity_at FROM external_sessions WHERE folder = f.folder
      ORDER BY at DESC LIMIT 1
    ) WHERE activity IS NULL`).run()
    stmt(db, 'DELETE FROM recent_folders WHERE activity IS NULL').run()
  })
}

// Invalidating any clean row advances the revision, including when refresh then drops it.
export function folderRevision(db: DatabaseSync) {
  return stmt(db, "SELECT seq FROM sqlite_sequence WHERE name = 'recent_folders'").get()?.seq
}

export function folderPage(db: DatabaseSync, after: RecentFolder | undefined, limit: number) {
  const select = 'SELECT folder, revision, activity FROM recent_folders WHERE activity IS NOT NULL'
  const order = 'ORDER BY activity DESC, folder LIMIT ?'
  if (!after) return stmt(db, `${select} ${order}`).all(limit) as unknown as RecentFolder[]
  // Two seeks avoid scanning the already visited part of a large timestamp tie.
  const tied = stmt(db, `${select} AND activity = ? AND folder > ? ${order}`).all(after.activity, after.folder, limit)
  if (tied.length < limit) {
    const older = stmt(db, `${select} AND activity < ? ${order}`).all(after.activity, limit - tied.length)
    for (const row of older) tied.push(row)
  }
  return tied as unknown as RecentFolder[]
}
