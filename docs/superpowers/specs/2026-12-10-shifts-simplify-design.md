# Shifts, simplified: a queue, grouped like Home and Tasks, run as normal sessions

TOOL-448. Replaces the first Shifts UI and its "New shift" window (TOOL-414, spec `2026-12-10-shifts.md`), which
Chad found "way too much" (2026-12-10). Takes cues from Jared's "Shifts: Night Shift, inside Orbit, for everyone"
proposal for the page shape, scheduling and how shifts are managed visually.

## Intent

The product question is unchanged: can I give the agent meaningful work at the end of my day and come back with less
work on my desk? The first version answered it with a long handoff form, one shift per handoff, each with its own time
window, and a fenced Codex-only worker. The redesign answers it the way Chad works: hand off a line of work whenever it
comes up, let it pile into tonight's shift (or a group of your own), and have each item run exactly as if he had
started the session himself, then read one morning brief.

## Decisions (Chad, 2026-12-10)

- Shifts are not Codex only. A shift uses the user's default model, or a model chosen for shifts in Settings.
- Each item runs as a normal Orbit session, "just like I was doing it": the chosen model and effort, the session's own
  connectors and Orbit's session tools, Auto permissions, in its own git worktree so the checkout is untouched. The
  optional check and the morning brief stay. The Codex-only fence (the contained route: no network, no MCPs, writes
  only to the copy, its reporting server and command/exec check) is removed.
- No connector work: shifts use the session's connectors.
- Layout and scheduling come first. When Night shift runs is a Settings preference; any group can also be started by
  hand.
- Queued work is dragged into groups the way Home and Tasks group (drop on an item to make a group, on a group to join,
  out to ungroup). There is one built-in group, Night shift, plus custom groups. A group runs together.
- Only Night shift runs on a schedule; custom groups start when Start is pressed.
- Shifts keep running while Orbit's window is closed. Starting while Orbit is fully quit, launch at login and no Dock
  icon belong to the background work on the menu bar (TOOL-445), not to this change.

## Goals

- Adding work takes one line: the Shifts page's add box, or "Add to a shift" from a thread.
- One glance at the Shifts page shows what runs tonight, what is held, what is running and how past nights went.
- Night shift starts on its own at the time set in Settings, and once a night at most.
- Every item ends in a state the morning brief can state plainly: done (check passed, or no check), check failed,
  needs you (its session waits on a question or approval), failed to start, stopped, or not started (out of time).
- Home and Agents show shift sessions as the ordinary sessions they are, labeled with their shift.

## Non-goals

- Jared's generated job draft ("How we'll know it's done"), permission presets, tool classes, recipes, time estimates,
  usage caps and 30-day stats.
- Starting while Orbit is fully quit, launch at login, waking a sleeping Mac (TOOL-445's background work).
- Per-group schedules, a Tasks entry ("Finish this tonight" in Tasks), chains between items ("after 1").
- Any containment beyond what the chosen provider's Auto mode already enforces.

## Anti-goals

- A form. Adding work never opens a window of fields.
- A second execution path. Shift sessions go through the same launcher, worktree and recovery code as sessions started
  from Home.
- Provider-specific behavior in the Shifts surface (memory: unified experience, vendor-neutral).

## Approaches considered

1. **A queue of items in groups, run as normal sessions (chosen).** One table of items, a group per item, a run per
   started group. Execution reuses the session launcher. Small, and every provider works the same way.
2. **Keep one shift per handoff, trim the window and page.** Chad's option B, passed: it keeps the per-shift time
   window and the form at the center, which is what felt like too much.
3. **Keep the fence, extend it per provider.** Chad's decision 1B, passed: Codex now, Claude after a sandbox proof,
   Gemini unavailable. Safer, but not every model and not how he works.

## Constraints

- The first Shifts data shipped hours earlier (v0.1.118). Its tables are replaced: a database with the old shape drops
  them on migrate (pre-launch; nuke and recreate over migration ceremony). Sessions that ran as workers stay as
  ordinary sessions.
- The check is run by Orbit, as a plain process in the item's worktree, after the session's turn ends; process starts
  wait on the process, never a clock, and Stop ends them (AGENTS.md).
- A shift's sessions run on this Mac only while Orbit runs; with the lid closed the Mac sleeps and work pauses. Keep
  awake holds a power assertion while a shift has work running (default on).
- Never launch Orbit through LaunchServices in checks; check UI in the fixture preview.

## The design

### What the user sees

```
Shifts                                         Night shift · 1:00 AM, Mon–Fri ›
 Running
  Night shift · started 1:00 AM · 2 of 5 done                         [Stop]
 ┌ Night shift ──────────── 3 · [Start now] ┐  ┌ Release prep ────── 2 · [Start] ┐
 │ Fix flaky sweep test            orbit    │  │ Draft release notes     orbit  │
 │ Tidy settings copy              orbit    │  │ Check update flow       orbit  │
 │ Rename usage rows       ✓ check orbit    │  └────────────────────────────────┘
 └──────────────────────────────────────────┘
 Queued
  Investigate slow search                    section
 Past
  Dec 10 · Night shift · 4 of 5 done · 1 needs you                         ›
 [ Describe something to have done…   folder ▾  model ▾  to Night shift ▾  Add ]
```

- **Groups.** Night shift is always first and always present (an empty one says "Drop work here to run it tonight").
  Custom groups follow, named "New group" when made by a drop (the name edits in place, as in Tasks). Each group shows
  its count and a Start button (Start now for Night shift). An empty custom group goes away.
- **Queued.** Items in no group yet, run by nothing until dragged into a shift (Chad: "drag and drop things they've
  queued into a shift"). Dropping an item here takes it out of its group.
- **Items** are one line: what to do, the folder's name, and small marks for a model override and a check. Clicking one
  opens it in place for editing: what to do, folder, model and effort (defaults to the shift model), check command, and
  Remove.
- **Add box** at the bottom: what to do, the folder (the last used one), the model (the shift model unless changed),
  and where it goes (Night shift by default, any custom group, or Queued).
- **Running.** A started group becomes a run: one line with its progress and Stop, its items listed with their state.
- **Past.** One line per finished run. Clicking it opens its morning brief.
- **Header.** When Night shift runs next, linking to Settings > Shifts; "Night shift is off" when no day is on.

### The morning brief

A run's page: "Night shift · Dec 10 · 4 of 5 done · 1 needs you", then its items in this order: needs you, check
failed, failed or not started, done. Each item shows what it was asked, its state, the check result, what changed in
its worktree (files, lines added and removed), the session's last message (its first lines), and Open session.

### Settings > Shifts

- Night shift: a start time and the days it runs (default 1:00 AM, every day).
- Model for shifts: "Same as my default model" (default) or a model, with its effort, using the existing model and
  effort pickers.
- Keep this Mac awake while a shift runs (default on).
- A line saying shifts start while Orbit is running, also with its window closed.

### From a thread

The thread's "Run as a shift" becomes "Add to a shift": it adds an item to Night shift with the composer's text (or,
when empty, "Continue the work in this session") and the thread's folder, linked to the thread, and says so in place
with a link to Shifts. No window opens. The item's session is told where it came from and can read the source thread
with Orbit's read_session tool.

### How an item runs

1. A run starts: Night shift at its scheduled time (or once Orbit is running again inside that night's window), or any
   group when Start is pressed. The group's items move into the run, in order; Night shift itself stays, empty.
2. Up to three items run at once (builder's call, below); the rest wait their turn.
3. For each item, Orbit makes a git worktree of its folder on a new local branch when the folder is in a Git repository
   (the folder itself otherwise), then starts an ordinary session there through the normal launcher: the item's model
   and effort (or the shift model, or the default model), Auto permissions, its connectors, Orbit's session tools, and a
   first message made of a short shift preamble plus what to do.
4. The preamble says: you are working unattended on a shift and nobody will answer until morning; do the whole task;
   when a check is given, make it pass; end with a short summary of what you did and anything left for the user.
5. When the session waits on the user (an approval or a question), the item is "needs you" and the run moves on; the
   session stays where it is, waiting, and shows Needs you on Home as any session does.
6. When its turn ends, Orbit runs the item's check (if any) in the worktree. A failed check sends the session one
   repair message with the failure's tail; when that turn ends the check runs again, and a second failure is final.
7. A run stops starting items at its cutoff: for Night shift the next workday start from Settings > Schedule (else 12
   hours after it started); custom groups have none. Items not started by then are "not started". Sessions already
   working carry on.
8. An item whose folder macOS has not yet let Orbit into in the background (a protected folder such as Documents,
   never opened in a session while the user was there) waits with "Waiting for macOS to let Orbit into its folder:
   open a session there once while you are here" (a protected folder inside its folder, as home holds Documents, is
   named instead: a session in the item's folder does not open it), starts once access arrives, and is "not started"
   with that reason at the cutoff. A shift never raises a macOS permission prompt with nobody there.
9. Stop on a run stops its working sessions through the normal Stop path and marks what has not finished as stopped.
10. On launch, wake and unlock, Orbit reconciles: a run's working items are matched to their sessions' state; a check
   cut off by a quit runs again; a Night shift whose start passed while Orbit was not running starts once if its cutoff
   has not.

### Tidying old items (TOOL-472, Chad 2026-12-12)

Each item leaves a worktree under the data root, an `orbit/shift-<id>` branch in its repository and its check logs.
Done on a session's card already removes a worktree with nothing left in it; the sweep covers the items nobody marks
Done, and the logs. It runs on launch, wake and unlock, and whenever a run finishes (`src/main/shifts/tidy.ts`). The
launch sweep waits for Orbit's first read of the sessions run outside it, so one in a terminal is seen first: every
provider listed once, or failing on two scans in a row (one not installed or signed out never lists, and its sessions
stay as an earlier launch last read them).

- An item is due once its run finished 7 days ago, its session is not running, it does not wait on the user (as the
  brief shows it), and no session has worked in its worktree for those 7 days (as its folder or one of its extra
  folders). Another item still to run there (a follow-up, one queued), a process working in the worktree (a terminal,
  a dev server), or a repository macOS has not let Orbit into in the background, leaves it for a later sweep. Each of
  these is asked again right before each step that stages or removes, in the repository's turn for a removal (Orbit's
  changes to one repository's worktrees run one at a time, as git half-writes a worktree's entry while it adds one):
  the processes are listed then and the store read after them.
- Nothing in it would be lost (the checks Done uses: no uncommitted file, untracked ones listed whatever the
  repository sets, no commit on its branch that no other branch or remote holds): the worktree, branch and check logs
  go.
- Otherwise Orbit commits what was left uncommitted onto the item's own branch (as Orbit, no hooks, unsigned), removes
  the worktree as git removes a clean one and keeps the branch; a later sweep deletes the branch once its work is held
  elsewhere or has landed on the main branch, merged, rebased or squashed (the same check as the Board's "merged",
  which a difference in whitespace alone does not pass, nor the same edit in another function, and which reads both
  sides the same way whatever diff settings the repository has). A worktree stays, logged, when git will not remove it plainly
  (a submodule, a lock), when another branch or none is checked out there (read again right before each removal, the
  staging and the commit), and when it has files git is told not to check for changes (assume-unchanged, skip-worktree). The
  landing check reads the main branch's history a commit at a time as git prints it, so a busy repository's history
  is never held whole.
- The item keeps its repository's common git dir (`shift_items.common_dir`), so its branch is found once its worktree
  and the folder it came from are both gone; only that repository and the object stores it borrows, and those they
  borrow in turn, are then read (and so gated). A worktree entry git still keeps for a folder deleted by hand is removed before the branch only when it
  is the item's own; a branch checked out in a worktree of the user's stays. A branch is deleted only at the commit
  its checks passed (one committed to since stays as it is), read in English whatever language git speaks, and so is
  the branch Done removes with its worktree, whose checks
  now run in the repository's turn too.
- Nothing asks and nothing is shown: `shift_items.tidied_at` marks an item once nothing of it is left, and until then
  each sweep looks at it again.

### What is removed

The contained route and everything only it needed: `src/main/providers/codex/contained.ts`, `src/main/shifts/sweep.ts`,
`src/main/shifts/tools.ts` (the reporting server), the command/exec check in `src/main/shifts/verify.ts`, reserved
decisions, briefs with outcome, context and pinned paths, the per-shift window and presets, `runs.execution`, the
`ShiftSheet` window, the Shifts rail, the live route test and its feasibility notes.

## Left to the builder

- Slot count: three at once.
- The Night shift default before the user sets one: 1:00 AM on every day, so a first "Add to a shift" does what its
  name says without a trip to Settings (my call).
- The worktree's location and branch naming: reuse the existing session worktree code.
- How the check's output is kept (a bounded log under the data root) and how much of it the repair message carries.
- Whether the check's result is bound to the content it ran on (reuse the existing tree hash when it comes cheaply).
