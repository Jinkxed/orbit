import type { DatabaseSync } from 'node:sqlite'
import { allocateWorkspace, type Workspace } from '../../../src/main/shifts/workspace'
import { addItem, createRun, finishSettledRuns, setPhase, setWorkspace } from '../../../src/main/store/shifts'
import { NIGHT_GROUP_ID, type ShiftItemPhase } from '../../../src/shared/shifts'
import { git } from '../git/repo'

/**
 * An item of a Night shift run that finished at `finishedAt` (epoch ms), settled as `phase`: in a git worktree of its
 * own off `repo`'s HEAD (`worktree`), or in `repo` itself. Its worktree's repository is recorded as a start records it,
 * or not (`recorded` false), as for an item made before Orbit recorded it. What the sweep of old items (shifts/tidy.ts)
 * finds.
 */
export async function finishedShiftItem(
  db: DatabaseSync,
  repo: string,
  {
    finishedAt,
    phase = 'done',
    worktree = true,
    task = 'Fix the export rows',
    recorded = true,
  }: { finishedAt: number; phase?: ShiftItemPhase; worktree?: boolean; task?: string; recorded?: boolean },
) {
  const { id } = addItem(db, { task, folder: repo, model: null, effort: null, check: 'npm test', sourceRunId: null, groupId: NIGHT_GROUP_ID })
  createRun(db, NIGHT_GROUP_ID, null, finishedAt - 3_600_000)
  let ws: Workspace | null = null
  if (worktree) {
    const head = await git(repo, 'rev-parse', 'HEAD')
    ws = await allocateWorkspace(repo, { root: repo }, id, head)
    setWorkspace(db, id, { workspace: ws.folder, branch: ws.branch, baseCommit: head, commonDir: recorded ? ws.common : null })
  } else {
    setWorkspace(db, id, { workspace: repo, branch: null, baseCommit: null, commonDir: null })
  }
  setPhase(db, id, ['waiting'], phase, null)
  finishSettledRuns(db, finishedAt)
  return { id, ws, branch: ws?.branch ?? null }
}
