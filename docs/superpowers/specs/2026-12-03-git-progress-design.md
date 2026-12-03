# Git progress on session cards (TOOL-22)

## Intent

Chad wants to see, on each session card, where that session's code stands without opening a terminal: which branch it
is on and whether the work is uncommitted, committed, or merged. Orbit drives agent sessions that mostly work in git
worktrees through a branch, commit, merge lifecycle; the card should show that lifecycle at a glance.

## Decided (Chad, 2026-12-03)

- Native feature, no plugin framework. A framework was considered and dropped: two self-hiding features do not justify
  one. Linear tickets stay native.
- Local git only. Orbit never fetches, never touches the network, never writes a ref. It reads what is on disk.
- Three states: uncommitted, committed, merged. "Released" is dropped (Orbit's release tags live on the squashed
  public mirror, not in local history, and other repos have no local release signal).
- The chip sits on the line under the title, after the folder (`research · ⎇ branch · 2 uncommitted · 1m ago`), on the card and in the thread header's status line. First placed in the worktree badge's spot in the title row; screenshots showed it cut titles to 35 to 100 px, so Chad moved it (2026-12-03). The worktree badge stays in the title row.
- Follow-up, not now: PR number and state read from a session's own `gh` calls.

## Goals, non-goals, anti-goals

- Goal: every card whose folder is in a git repo shows branch plus state, kept current while Orbit runs.
- Goal: a card keeps showing "merged" after `ship` removes its worktree and branch.
- Non-goal: remote state (pushed, PR open, CI). Non-goal: any toggle or setting.
- Anti-goal: Orbit slowing down or hammering repos with git processes; Orbit changing any repo state.

## Behavior

State of a folder, first match wins:

| State | Rule | Chip |
|---|---|---|
| uncommitted | `git status --porcelain` lists changes | `⎇ branch · N uncommitted` |
| merged | not the base branch, and HEAD's work is on the base branch: HEAD is an ancestor of the base (local or its remote-tracking ref) and reached it through a merge, not by lying on its first-parent line; or the branch's diff from the merge base is patch-equivalent to a commit there (squash); or every commit the branch has beyond the base has a patch-equivalent there (rebase and merge). A fast-forward merge reads clean: local history cannot tell it from a fresh branch | `⎇ branch · merged` |
| committed | not the base branch, and HEAD has commits the base lacks | `⎇ branch · committed` |
| clean | anything else (the base branch itself, a fresh branch, detached HEAD with nothing pending) | `⎇ branch` |

- Base branch, from local data only: `refs/remotes/origin/HEAD`'s target name, else a local `main`, else `master`; none
  means no base, and only uncommitted or clean can show. Merged checks both the local base and `origin/<base>`.
- Detached HEAD shows the short sha in place of the branch.
- A folder not in a git repo shows no chip. Only git saying so (`not a git repository`) counts: a repository git
  distrusts (`safe.directory`) or cannot read (broken config) is a failed read, its row kept, never "worktree removed".
- The repository is found first (`rev-parse`), then status, refs and the filter read run in the folder with discovery
  stopped above that worktree root (`GIT_CEILING_DIRECTORIES`), and every later read runs in the common git dir: a
  worktree whose `.git` file goes between the reads fails the read rather than reading the repository around it.
- Folder gone (worktree removed): keep the last stored state, marked gone. On first noticing, if the stored state was
  not merged, check the stored head sha against the repo's base once (the repo's common git dir is stored); merged if
  its work is there, else the last state stands. A folder that is not there is never probed.
- Removal mid-way counts as gone too. `git worktree remove` (which `ship` runs) deletes a folder over seconds and can
  drop its `.git` file first, so a read in that window sees the repository around the folder, or none. Each reading
  stores the worktree root it read in (`rev-parse --show-toplevel`, in the same call as the common git dir); a
  reading in a root strictly above the stored one goes through the gone path above and is never stored. Any other
  change of root (a repository made inside the folder, or an unrelated one) is stored as a normal reading. A folder read at a
  commit before that now reads in no repository goes through the gone path too; one with no stored head is forgotten.
  A folder that reads in its stored root again (or is recreated there) is stored as read and is no longer gone.
- A folder whose existence cannot be told (macOS refuses the stat: a privacy prompt, a protected folder) is a failed
  read, not a gone one: its row stays as it was, and the failure is logged once. The check is asynchronous, so a
  stalled mount never blocks the main thread.
- git runs with no terminal prompt (`GIT_TERMINAL_PROMPT=0`) and no lazy fetch (`GIT_NO_LAZY_FETCH=1`): a credential
  prompt fails at once, and a partial clone never reaches the network for a missing object.
- The background status runs no command a repository's config names: no fsmonitor, and every configured filter driver
  (read with one `git config --get-regexp` beside the other reads) gets an empty clean and process and `required=false`,
  passed as `GIT_CONFIG_*` variables so a driver name with `=` in it cannot dodge them, numbered after any the
  environment already sets (those stay). Status does not look into submodules for changes of their own
  (`--ignore-submodules=dirty`): it would read each in a child git that takes none of the overrides, so a submodule's
  own filter would run; a submodule moved to another commit still shows. A stat-dirty filtered file (git-lfs's
  included) can read changed; no filter code ever runs.
- The squash check writes nothing to the repository: its throwaway commit goes to an object dir of its own (made under
  the temp folder for the check and removed after), the repository's objects read as an alternate (C-quoted when the
  path holds a colon), so a read-only repository checks the same.
- A rebase-and-merge reading needs no merge commit in the branch's range: `git cherry` passes over merges, so a merge
  carrying its own edit (an integration fix) would read as landed when that edit is on no base.
- A base ref sharing no history with HEAD (a squashed public mirror) is left out of every walk and check; each ref's
  merge base is found once and reused by the squash check.
- With nothing ahead, merged needs every base ref holding HEAD to have reached it through a merge: one with HEAD on its
  own line (a fresh branch cut from `origin/main`, while local `main` merged `origin/main` in) reads clean.
- Untracked files count as git lists them by default: a new folder counts once, whatever it holds. Listing every file
  (`--untracked-files=all`) could pass the output buffer or the 10 s cap on a large untracked tree, failing every read.

Hover tooltip: the branch, a plain sentence for the state (`2 files changed, not committed`, `3 commits not on main`,
`Merged into main`), and `Worktree removed` when gone. The worktree's name and path stay with the worktree badge in the title row.

## Freshness and cost

- Probed after each outside-watcher scan pass (60 s, window focus, session-folder changes), fire and forget,
  single-flight, never blocking the scan or a list call.
- Folders probed: distinct folders of external sessions and runs active in the last 30 days, four at a time, each git
  command capped at 10 s. A folder active in the last hour is due after 15 s, an older one after 5 minutes; a folder
  in no repository is re-checked every 10 minutes. A folder that leaves the 30-day window (or whose sessions were
  dismissed) loses its row, so its card shows no state rather than a frozen one; a gone folder's row stays.
- Commits ahead and merged are cached in memory by repository (common git dir), head sha and base ref shas (a shallow
  clone or graft sees other ancestry for the same shas), so an unchanged branch reruns no rev-list, cherry or squash
  check on later passes.
- A change to any stored state broadcasts the same row reload Linear tickets use (`outside` plus throttled `sessions`).

## Data

- Table `git_progress` keyed by absolute folder: branch, head sha, state, changed-file count, commits ahead, base name,
  common git dir, worktree root (`toplevel`, compared on each read to tell a removal mid-way), gone flag. A write that
  changes nothing stored is a no-op.
- `OutsideRow.git?` and `SessionThread.git?` (type `GitProgress` in `src/shared/git.ts`), read from the table in one
  query per list call, absent when the folder has no row.

## Approaches considered

1. Plugin framework with Linear and git as plugins: dropped by Chad as premature.
2. Probe inline in the list builders: rejected, list calls are synchronous and would spawn git per row.
3. Background probe into a table, rows read the table (chosen): matches how Linear tickets reach rows, survives
   worktree removal, costs nothing on list calls.

## Left to the builder

The git helper (`git()`, `squashMerged`) moves out of `outside/worktreeCleanup.ts` into a shared main-side module both
use; `squashMerged` takes a commit instead of assuming HEAD.
