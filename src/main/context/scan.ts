import { realpath, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MAX_SCANNED_FILES } from '../../shared/types'
import type { NormalizedEvent, Run } from '../../shared/types'
import { type Access, mayTouch } from '../backgroundAccess'
import { isInside } from '../paths'
import { isWriteEvent } from '../store/runs'

/** Folders the home walk never enters: VCS data, dependencies and build output. */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', '.next', '.cache', 'target', 'coverage', '.turbo',
])

const real = (p: string): Promise<string> => realpath(p).catch(() => p)

/**
 * Folders a tool-reported path is ignored inside. Narrower than SKIP_DIRS: a file an agent wrote on purpose (say
 * dist/report.md) is a deliverable even though the home walk would not look there.
 */
const TOOL_SKIP_DIRS = new Set(['.git', 'node_modules'])

/** True when any folder segment of `rel` (a path below some root) is .git or node_modules. */
const skippedBelow = (rel: string): boolean => rel.split(sep).slice(0, -1).some((seg) => TOOL_SKIP_DIRS.has(seg))

/**
 * Absolute and realpath-resolved when the file exists, else its resolved parent plus the name. Null, untouched, for a
 * path `access` may not touch (mayTouch).
 */
async function normalize(path: string, cwd: string, access: Access): Promise<string | null> {
  const abs = isAbsolute(path) ? resolve(path) : resolve(cwd, path)
  if (!mayTouch(access, abs)) return null
  const direct = await realpath(abs).catch(() => null)
  if (direct) return direct
  return join(await real(resolve(abs, '..')), abs.slice(abs.lastIndexOf(sep) + 1))
}

/** Files under `dir` (not following symlinks, skipping SKIP_DIRS) with mtime at or after `sinceMs`. */
async function walkChanged(root: string, sinceMs: number): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = []
  let examined = 0
  let truncated = false
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (truncated) return
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(full)
      } else if (e.isFile()) {
        if (examined >= MAX_SCANNED_FILES) {
          truncated = true
          return
        }
        examined++
        try {
          if ((await stat(full)).mtimeMs >= sinceMs) files.push(full)
        } catch {
          // vanished mid-scan
        }
      }
    }
  }
  await walk(root)
  return { files, truncated }
}

/**
 * The files a run changed since `sinceMs` (its start, or its previous scan): every file in the goal's home folder
 * modified since then (at most MAX_SCANNED_FILES examined, then truncated is true), plus the paths the given write
 * tool events reported (Claude Write/Edit/MultiEdit/NotebookEdit, Codex fileChange), which cover project folders
 * outside the home.
 * Absolute, realpath-resolved, de-duplicated; tool paths inside .git or node_modules (below the run folder
 * or home) are ignored, wherever those folders sit on disk. Nothing `access` may not touch (for `background`:
 * mayTouchInBackground, a guarded folder Orbit holds no grant for yet) is walked, resolved or listed, the home and the
 * run folder included: a file skipped so is not found by a later scan unless it changes again after the grant.
 */
export async function filesChangedInRun(
  run: Pick<Run, 'folder'> & { sinceMs: number },
  events: NormalizedEvent[],
  homeFolder: string,
  access: Access,
): Promise<{ paths: string[]; truncated: boolean }> {
  const found = new Set<string>()
  let truncated = false
  const since = run.sinceMs
  const home = homeFolder && mayTouch(access, homeFolder) ? await realpath(homeFolder).catch(() => null) : null
  if (home && Number.isFinite(since)) {
    const walked = await walkChanged(home, since)
    truncated = walked.truncated
    for (const f of walked.files) found.add(f)
  }
  const folder = mayTouch(access, run.folder) ? await real(run.folder) : run.folder
  for (const e of events) {
    if (!isWriteEvent(e) || !e.paths) continue
    for (const p of e.paths) {
      const path = await normalize(p, folder, access)
      if (path === null) continue
      const root = [folder, home].find((r) => r && isInside(r, path))
      if (!skippedBelow(root ? relative(root, path) : path)) found.add(path)
    }
  }
  return { paths: [...found].sort(), truncated }
}
