import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { isInside } from '../paths'

/**
 * The temp roots, each as given and as resolved (macOS links /var to /private/var and /tmp to /private/tmp). macOS's
 * per-user temp folders sit under /var/folders whatever TMPDIR says, so a process with TMPDIR pointed elsewhere (an
 * agent's sandbox) still counts them.
 */
export function tempRoots(): string[] {
  const roots = new Set<string>()
  for (const tmp of [tmpdir(), '/tmp', '/var/folders']) {
    roots.add(tmp)
    try {
      roots.add(realpathSync(tmp))
    } catch {
      // A missing root only means nothing lives under it.
    }
  }
  return [...roots]
}

/**
 * A folder in a system temp directory: scratch space no person keeps work in (Orbit's housekeeping, smoke, test and
 * acceptance homes, Claude Code's per-session scratch tree, one-off probes). Claude desktop's own scratch workspaces
 * live under ~/Library, not here, so the sessions started there stay tracked.
 */
export const inTempFolder = (folder: string, roots: string[]): boolean => roots.some((root) => isInside(resolve(root), resolve(folder)))
