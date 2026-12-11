# Shifts, simplified: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the first Shifts UI, its "New shift" window and its Codex-only contained worker with a queue of
items in groups (Night shift plus custom groups), run as ordinary sessions in their own git worktrees, Night shift on a
schedule from Settings, and one morning brief per run.

**Architecture:** One store (`src/main/store/shifts.ts`) over three tables (groups, items, runs). One runner
(`src/main/shifts/runner.ts`, replacing `dispatcher.ts`) that starts each item through `RunSupervisor.startRun` like
any session, follows it through the supervisor's run hooks, runs its check as a plain process, and schedules Night
shift. The renderer's Shifts page mirrors the Tasks page (sections, group cards on Home's card frame, drag and drop
through `useDragDrop`), and the add box is the shared `SessionComposer`.

**Tech Stack:** Electron, TypeScript, React, node:sqlite (`DatabaseSync`), vitest, the in-repo design system
(`@orbit/design-system`).

**Spec:** `docs/superpowers/specs/2026-12-10-shifts-simplify-design.md` (TOOL-448). The shared contract is already
written: `src/shared/shifts.ts` and the `shifts` bridge in `src/shared/types.ts`. Implementers do not change either
without saying so in their report (additive changes only).

## Global Constraints

- Verification floor: `pnpm typecheck` and `node --run test` (never `pnpm test`); pass files after `--`.
- Process starts wait on the process, never a clock: in Orbit a start waits while the process runs, fails at once with
  its output when it exits, and is ended by Stop; in tests use `waitUntil` (tests/processes.ts), no per-test limits.
- Never launch Orbit through LaunchServices; never run anything against the real data root
  (`~/Library/Application Support/Orbit/Data`); use temp folders.
- No em dashes anywhere (code, comments, copy). Comments in the repo's style: full sentences, what and why.
- UI copy is plain and short; no tool names, paths or mechanics in what the user reads.
- Soft delete for items (`removed_at`), never hard delete.
- No provider-specific behavior in Shifts: every provider goes through the same path.
- A shift item's session uses permission profile `'auto'`.
- `SHIFT_SLOTS` (3) items of one run work at once.
- Night shift default: 1:00 AM, every day (`DEFAULT_SHIFT_SETTINGS`).
- Night shift cutoff: `nextWorkdayStart(schedule, startedAt)` from Settings > Schedule, else 12 hours after it starts.
- One repair turn after a failed check; a second failure is final (`check_failed`).

## Review Focus

1. Orbit was not running at Night shift's time and opens later that night: the run starts once, at launch, if its
   cutoff has not passed; after the cutoff it does not start and the items stay in Night shift for the next night.
2. The Mac slept or Orbit restarted mid-run: on launch, wake and unlock, items marked working whose sessions are idle
   are handled as if their turn just ended; a check cut off by a quit runs again.
3. An item whose folder is gone or whose model is no longer offered: that item fails with the reason in words and the
   run moves on to the next.
4. A group started twice (a double click, the schedule firing beside a manual start): the second start is refused
   with why; nothing runs twice.
5. A check that never exits: Stop on the run ends it; nothing waits on a clock.

Each line has its test in the task that owns the code (Task 2 for 1, 2, 3, 5; Task 1 for 4).

---

### Task 1: Store, schema and migration (main)

**Files:**
- Modify: `src/main/store/schema.sql` (replace the shift tables, lines ~740-855; drop the `execution` column comment
  on `runs`)
- Modify: `src/main/store/db.ts` (a `dropShiftsV1` step; take `execution` out of `ADDED_RUN_COLUMNS`)
- Rewrite: `src/main/store/shifts.ts`
- Test: `tests/main/shifts/store.test.ts` (rewrite)

**Interfaces:**
- Consumes: `src/shared/shifts.ts` types.
- Produces (all take `db: DatabaseSync` first and `now = Date.now()` last where they write):
  - `NIGHT_GROUP_ID = 'night'`
  - `shiftsState(db, nextNight: number | null): ShiftsState`
  - `getRun(db, id: string): ShiftRun | null`
  - `addItem(db, input: NewShiftItem & { sourceKey: string | null }, now?): ShiftItem` (groupId `'night'` means
    Night shift; null means Queued; a custom id must name a live custom group)
  - `updateItem(db, itemId, patch: ShiftItemPatch, now?): void` (only an item not in a run)
  - `removeItem(db, itemId, now?): void` (sets `removed_at`; an empty custom group it leaves goes away)
  - `moveItem(db, itemId, groupId: string | null, now?): void` (same rule)
  - `groupItems(db, name: string, itemIds: string[], now?): ShiftGroup`
  - `renameGroup(db, groupId, name, now?): void` (Night shift is not renamed)
  - `createRun(db, groupId, opts: { slotAt: number | null; stopStartingAt: number | null }, now?): ShiftRun` (moves the
    group's live items into the run in order, phase `'waiting'`; throws `'Nothing to run in <name>'` when empty and
    `'Night shift already ran for this night'` when a run with that `slotAt` exists; a custom group goes away)
  - `runItems(db): ShiftItemRow[]` (every item of an unfinished run, with its run's `stopStartingAt`, `stopped`)
  - `setPhase(db, itemId, from: readonly ShiftItemPhase[], to: ShiftItemPhase, detail: string | null, now?): boolean`
  - `setSession(db, itemId, runId: string, now?)`, `setWorkspace(db, itemId, ws: { workspace; branch: string | null; baseCommit: string | null }, now?)`
  - `recordCheck(db, itemId, check: Omit<ShiftCheck, 'ranAt'>, now?)`, `recordOutcome(db, itemId, o: { summary: string | null; changes: ShiftChanges | null }, now?)`, `countRepair(db, itemId, now?)`
  - `finishSettledRuns(db, now?): string[]` (marks runs whose items are all settled finished; returns their ids)
  - `stopRun(db, shiftRunId, now?): boolean`
  - `itemByRun(db, runId: string): ShiftItemRow | null`
  - `shiftLinks(db): Map<string, ShiftLink>` (keyed by session run id; the source thread's run id gets a `'source'`
    link while its item waits or runs, the item's own session a `'worker'` link; label `"<run or group name>: <PHASE_WORDS>"`,
    `"In <group name>"` while queued in a group)
  - `workspaceReserved(db, path: string): boolean` (true while an item using that worktree is waiting, working or
    checking)

- [ ] **Step 1: Write the failing store tests**, in `tests/main/shifts/store.test.ts` on a fresh `openDb(':memory:')`
  (or the temp-file pattern the old test used), each asserting exact values:
  - `migrate` makes the Night shift group: `shiftsState(db, null).groups[0]` equals `{ id: 'night', name: 'Night shift', kind: 'night', items: [] }`.
  - a database with the old shape (`CREATE TABLE shifts (id TEXT PRIMARY KEY, brief TEXT NOT NULL)` plus a
    `runs.execution` column) migrates to the new tables, with the old ones and `runs.execution` gone.
  - `addItem` with groupId `'night'`, `null` and a custom id lands in that group, Queued and that group, in order.
  - `groupItems('New group', [a, b])` makes a custom group holding a then b; moving both out removes the group.
  - `createRun` on Night shift moves its items (phase `'waiting'`, positions kept), leaves Night shift empty and
    present; on a custom group removes the group; on an empty group throws `Nothing to run in Night shift`.
  - two `createRun` calls with the same `slotAt` (Review Focus 4): the second throws
    `Night shift already ran for this night`; a second manual start of the same now-empty group throws
    `Nothing to run in Night shift`.
  - `updateItem` and `moveItem` on an item in a run throw `It is already running`.
  - `removeItem` sets `removed_at` (the row stays) and the item leaves `shiftsState`.
  - `setPhase` moves only from the listed phases; `finishSettledRuns` finishes a run once every item is settled and
    returns its id; the run then shows under `past` with `finishedAt` set.
  - `shiftLinks` gives the worker link `{ role: 'worker', label: 'Night shift: Working' }` and the source link.
- [ ] **Step 2: Run them to see them fail:** `node --run test -- tests/main/shifts/store.test.ts`.
- [ ] **Step 3: Implement** the schema (spec "Data" below), `dropShiftsV1` (runs inside `migrate` before
  `db.exec(schema)`: when `shifts` has a `brief` column, drop `shift_verifications`, `shift_decisions`,
  `shift_reports`, `shift_attempts`, `shift_items`, `shifts`, then `dropColumns(db, 'runs', ['execution'])`; after
  `db.exec(schema)`, `INSERT OR IGNORE` the Night shift group), and the store functions.
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** `TOOL-448: shifts store: groups, items, runs`.

**Data** (`schema.sql`; times epoch ms; JSON columns as text):

```sql
CREATE TABLE IF NOT EXISTS shift_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('night', 'custom')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shift_runs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('night', 'custom')),
  slot_at INTEGER UNIQUE,
  started_at INTEGER NOT NULL,
  stop_starting_at INTEGER,
  finished_at INTEGER,
  stopped_at INTEGER
);
CREATE TABLE IF NOT EXISTS shift_items (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  folder TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  check_command TEXT NOT NULL DEFAULT '',
  source_run_id TEXT,
  group_id TEXT REFERENCES shift_groups(id),
  shift_run_id TEXT REFERENCES shift_runs(id),
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  removed_at INTEGER,
  phase TEXT,
  phase_detail TEXT,
  run_id TEXT,
  workspace TEXT,
  branch TEXT,
  base_commit TEXT,
  check_result TEXT,
  check_exit INTEGER,
  check_log TEXT,
  check_detail TEXT,
  check_at INTEGER,
  changes TEXT,
  summary TEXT,
  repairs INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS shift_items_group ON shift_items(group_id);
CREATE INDEX IF NOT EXISTS shift_items_shift_run ON shift_items(shift_run_id);
CREATE INDEX IF NOT EXISTS shift_items_run ON shift_items(run_id);
```

---

### Task 2: The runner (main)

**Files:**
- Create: `src/main/shifts/runner.ts` (replaces `dispatcher.ts`, which Task 3 deletes)
- Create: `src/main/shifts/check.ts` (the item's check as a plain process)
- Modify: `src/main/shifts/workspace.ts` (keep `sourceHead`, `allocateWorkspace`, `workspacesDir`, `evidenceDir`;
  add `workspaceChanges`; delete the fence-only helpers once Task 3 removes their callers)
- Modify: `src/shared/schedule.ts` (add `previousWorkdayStart`)
- Test: `tests/main/shifts/runner.process.test.ts` (new; reuse the fake provider and git fixtures
  `tests/main/shifts/dispatcher.process.test.ts` uses), `tests/main/shifts/check.process.test.ts`,
  `tests/shared/schedule.test.ts` (add cases)

**Interfaces:**
- Consumes: Task 1's store functions; `RunSupervisor.startRun(provider, message, opts: StartOptions)` with
  `{ folder, model, effort, permissionProfile: 'auto', parentRef?, onCreated }`; the supervisor's `RunHooks`
  (`onTurnEnded`); the waits-on-you signal and last-message read named in the code map (below).
- Produces:
  - `class ShiftRunner` with `constructor(deps: ShiftRunnerDeps)`, `start(groupId: string): ShiftRun`,
    `stop(shiftRunId: string): Promise<void>`, `turnEnded(run: Run): void`, `waitsChanged(run: Run): void`,
    `reconcile(): Promise<void>`, `armSchedule(): void`, `nextNight(): number | null`, `close(): void`
  - `interface ShiftRunnerDeps { db; runs: Pick<RunSupervisor, 'startRun' | 'continueRun' | 'interrupt'>; settings(): ShiftSettings; schedule(): WorkSchedule; startingChoice(model: string | null, effort: string | null): { provider: Provider; model: string; effort: string | null }; lastMessage(runId: string): Promise<string | null>; changed(): void; holdAwake?(): () => void; runCheck?: typeof runCheck; now?(): number; log?(m: string): void }`
  - `shiftMessage(item: Pick<ShiftRunItem, 'task' | 'check'>, where: { workspace: string; branch: string | null; baseCommit: string | null }, source: string | null): string`
  - `runCheck(input: { command: string; cwd: string; logPath: string; signal: AbortSignal }): Promise<{ result: ShiftCheckResult; exitCode: number | null; detail: string | null }>`
  - `workspaceChanges(root: string, base: string): Promise<ShiftChanges>` (tracked diff against `base` plus untracked
    files, as `git diff --numstat` and `git ls-files --others --exclude-standard` report them)
  - `previousWorkdayStart(schedule: WorkSchedule, at: number): number | null` (the latest start at or before `at`)

- [ ] **Step 1: Write the failing tests.**
  - `check.process.test.ts`: `exit 0` gives `{ result: 'passed', exitCode: 0 }`; `echo boom; exit 3` gives `failed`,
    exit 3, `detail` ending in `boom`, and the log file holds `boom`; an abort during `sleep 1000` resolves `failed`
    with `detail` `'Stopped'` and leaves no process (Review Focus 5).
  - `schedule.test.ts`: `previousWorkdayStart` for days [0..6] at 01:00 in `America/Chicago`, asked at 03:00 local,
    is 01:00 that day; asked at 00:30, 01:00 the day before; with no days, null.
  - `runner.process.test.ts`, each with a temp git repo and an isolated data root:
    - `start('night')` with two items starts both sessions with `permissionProfile: 'auto'`, each in its own worktree
      on branch `orbit/shift-<8 chars of the item id>`, first message from `shiftMessage`; a third item waits while
      `SHIFT_SLOTS` are taken only when there are more than three.
    - a turn that ends with the check passing gives `done`, `check.result` `'passed'`, `changes` from the worktree and
      `summary` from `lastMessage`.
    - a failing check sends one repair message through `continueRun` with the failure's tail; a second failure gives
      `check_failed` and no third turn.
    - a session that waits on the user gives `needs_you`, and the next waiting item starts in its slot.
    - a folder that is not in a repository runs in the folder itself (`workspace` equals the folder, `branch` null).
    - Review Focus 3: a missing folder, and a model `startingChoice` rejects, each give `failed` with the reason, and
      the run's next item still starts.
    - `stop` interrupts working sessions, aborts a running check, and marks waiting items `stopped`.
    - Review Focus 1: with Night shift at 01:00 and `reconcile()` at 03:00 local before the 09:00 workday start, one
      run starts with `slotAt` 01:00; a second `reconcile()` starts nothing; at 10:00 nothing starts and the items stay
      in Night shift.
    - Review Focus 2: an item left `working` whose session's run is idle is finished by `reconcile()` (its check runs);
      one left `checking` runs its check again.
    - keep awake is held while an item is working or checking and let go when none is (with `keepAwake` on), never
      held with it off.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** The runner reads its state from the store on every step (no in-memory copy beyond timers
  and abort controllers), so a restart resumes from the rows. `start` resolves the cutoff (Night shift: Global
  Constraints; custom: null), calls `createRun`, then pumps. Pumping starts waiting items in position order while fewer
  than `SHIFT_SLOTS` are active and now is before the cutoff (past it, waiting items become `not_started`). Starting an
  item: `startingChoice(item.model, item.effort)`; `sourceHead(folder)` then `allocateWorkspace` at its HEAD (no
  repository: the folder itself; a missing folder: `failed` with `Folder not found: <folder>`); `startRun` with the
  item's source thread as `parentRef` when it has one. `turnEnded` for an item's run: waiting on the user gives
  `needs_you`; a failed or interrupted turn gives `failed` with the run's error; otherwise `checking`, the check (none:
  `done`), the repair rule, then `recordOutcome` and `finishSettledRuns`. `armSchedule` sets one timer for
  `min(nextNight, the next cutoff)` (capped at 2^31-1 ms); on fire, a Night shift slot whose cutoff has not passed and
  that has not run starts once (`slotAt` = the slot). Every state change calls `deps.changed()`.
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** `TOOL-448: shift runner: items run as ordinary sessions, checks, Night shift schedule`.

`shiftMessage` copy (exact):

```
You are working on a shift: the user handed this off and is away, so nobody will answer questions until they are back.
Do the whole task. If something needs the user's decision, choose the safest reasonable option and say what you chose.
You are in <workspace>, a git worktree on branch <branch> made from <short base commit> (omit the worktree sentence when the folder is not in a repository).
<When a check is given:> When you are done, this check must pass: <check>. Run it yourself before you finish.
<When it came from a thread:> It was added from the session <orbit link>; read it with the read_session tool if you need its context.
End with a short summary of what you did and anything left for the user.

Task:
<task>
```

---

### Task 3: Wiring, the bridge and removing the contained route (main)

**Files:**
- Modify: `src/main/ipc.ts`, `src/preload/index.ts` (the `shifts` bridge exactly as `src/shared/types.ts` defines it;
  inputs checked for shape in main: text lengths from `SHIFT_TASK_CHARS`, `SHIFT_CHECK_CHARS`,
  `SHIFT_GROUP_NAME_CHARS`, an absolute folder, a check with no line break)
- Modify: `src/main/app.ts` (build `ShiftRunner`; `onTurnEnded` and the waits-on-you change call it; `reconcile` and
  `armSchedule` at launch, on resume, on unlock and on a `shifts` settings save; board rows' `shift` from
  `shiftLinks`; `workspaceReserved` for worktree cleanup)
- Modify: `src/main/supervisor.ts` (remove `execution`, `SHIFT_CODEX_ONLY`, `SHIFT_NOT_FENCED`, the fence and
  `beforeContinue` shift paths), `src/main/store/runs.ts`, `src/main/providers/types.ts` (`ContainedExecution`,
  `RunConfig.contained`), `src/main/providers/codex/adapter.ts`, `src/main/providers/codex/lockdown.ts`,
  `src/main/sessionTools/server.ts` (shift worker handling), `src/main/outside/worktreeCleanup.ts` (shift workspaces
  are ordinary worktrees now), `src/shared/outside.ts` (drop the `shift.needsYou` rule), `src/main/sessions.ts`,
  `src/main/shell.ts`, `src/main/terminal/manager.ts`, `src/main/outside/file.ts`, `src/main/menuBar/menuBar.ts`
  wherever they read the removed names
- Delete: `src/main/providers/codex/contained.ts`, `src/main/shifts/dispatcher.ts`, `src/main/shifts/sweep.ts`,
  `src/main/shifts/tools.ts`, `src/main/shifts/verify.ts`, `tests/live/shiftRoute.live.test.ts` and the tests of the
  deleted files (`tests/main/shifts/contained.test.ts`, `dispatcher.process.test.ts` after Task 2 took its fixtures,
  `sweep.process.test.ts`, `tools.test.ts`, `verify.process.test.ts`, `projectRoots.process.test.ts` if only the fence
  used it)
- Modify: `docs/feasibility.md` (the "Shifts: the contained Codex route" section becomes two sentences: removed on
  2026-12-10, TOOL-448, shifts run as ordinary sessions; the probes are in git history),
  `docs/superpowers/specs/2026-12-10-shifts.md` (a first line pointing to the simplified design)
- Test: `tests/main/ipc.test.ts`, `tests/main/supervisor.test.ts`, `tests/main/sessionTools/server.test.ts`,
  `tests/main/providers/codex.lockdown.test.ts`, `tests/main/outside/worktreeCleanup.test.ts`,
  `tests/shared/outside.test.ts` (update to the new names; delete cases for removed behavior)

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: the `shifts` bridge; `BoardRow.shift: ShiftLink` from `shiftLinks`.

- [ ] **Step 1: Write the failing ipc tests:** each bridge method reaches the store or runner with the parsed input;
  `add` refuses a relative folder (`Choose a folder`), an empty task (`Say what to do`), a check with a line break
  (`The check is one command line`), each with that message.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement the wiring, then delete and clean up the contained route** until
  `grep -rn -E "contained|SHIFT_CODEX_ONLY|execution === 'shift'|shiftTools|endLeftovers" src tests` finds nothing
  shift-related.
- [ ] **Step 4: Run** `pnpm typecheck` and `node --run test -- tests/main tests/shared`; all pass.
- [ ] **Step 5: Commit** `TOOL-448: shifts bridge and wiring; the contained route is removed`.

---

### Task 4: The Shifts page and the morning brief (renderer)

**Files:**
- Rewrite: `src/renderer/shifts/Shifts.tsx`, `src/renderer/shifts/Shifts.module.css`,
  `src/renderer/shifts/ShiftDetail.tsx` (the brief; rename to `ShiftBrief.tsx`), `src/renderer/shifts/useShifts.ts`,
  `src/renderer/shifts/words.ts`
- Create: `src/renderer/shifts/ShiftGroupCard.tsx`, `src/renderer/shifts/ShiftItemRow.tsx`,
  `src/renderer/shifts/useShiftDrag.ts`
- Delete: `src/renderer/shifts/ShiftSheet.tsx`, `ShiftSheet.module.css`, `tests/renderer/ShiftSheet.test.tsx`
- Modify: `src/renderer/App.tsx` (the Shifts view: state, run picked, opening a session), `src/renderer/views.ts`
  (the Shifts view keeps a picked run id), `src/renderer/fixtures/orbit.fixture.ts` (shifts state with Night shift,
  one custom group, Queued, one active and two past runs)
- Test: `tests/renderer/Shifts.test.tsx` (rewrite), `tests/renderer/useShifts.test.tsx`

**Interfaces:**
- Consumes: `bridge.shifts.*`, the `shifts` change event, `ShiftsState`, `ShiftRun`, `runSummary`, `briefOrder`,
  `PHASE_WORDS`, `CHECK_WORDS`, `changesWords`, `nightWords`; `useDragDrop` (`src/renderer/state/useDragDrop.ts`);
  the Tasks group card frame (`boardStyles.card`, `band`, `GroupLabel`, `useInlineEdit`, `MoreMenu`); `ColumnHead`;
  `SessionComposer` in `start` mode.
- Produces: `Shifts` props `{ bridge, state: ShiftsState | null, selectedRunId, now, onSelectRun(id | undefined), onOpenSession(sessionKey), onOpenSettings() }`.

Layout, top to bottom (spec "What the user sees"): header (title, then `Night shift · <nightWords>` as a link to
Settings > Shifts, or `Night shift is off`); Running (one line per active run: name, `runSummary`, Stop; its items as
rows with their `PHASE_WORDS`); group cards (Night shift first, `Drop work here to run it tonight` when empty, `Start
now`; custom groups with Rename and Dissolve in More and `Start`); Queued (a drop target that takes an item out of its
group); Past (one line per run: date, name, `runSummary`; click opens the brief); the add box at the bottom.

- [ ] **Step 1: Write the failing tests** in `tests/renderer/Shifts.test.tsx` with a fake bridge:
  - renders Night shift first with its items, the custom group, Queued and Past from a `ShiftsState`.
  - dropping an item on a Queued item calls `group('New group', [target, dragged])` and opens the new group's name
    for editing (as Tasks does for tasks in no group); dropping on a group card, or on an item inside one, calls
    `move(item, groupId)`; dropping on Queued calls `move(item, null)`; dropping on its own group or a Queued item on
    Queued is refused (no call, the target does not light).
  - Start now calls `start('night')`; Stop on a run calls `stop(runId)`; a refused start shows its message.
  - clicking an item opens it in place; editing what to do and pressing Enter calls `update(id, { task })`; Remove
    calls `remove(id)`.
  - the add box adds with `{ task, folder, model, effort, check: '', sourceRunId: null, groupId: 'night' }` by
    default, and with the picked group or `null` (Queued).
  - clicking a past run shows its brief: header `Night shift · <date> · 4 of 5 done · 1 needs you`, items in
    `briefOrder`, each with its state, check words, `changesWords`, summary and Open session.
  - items of a run are not draggable.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** The add box is `SessionComposer` in `start` mode with two additions behind optional
  props (no second composer): no permission picker, and a destination dropdown (`Night shift`, each custom group,
  `Queued`) beside the model. Its model defaults to the shift model from `parseShiftSettings(settings.get('shifts'))`
  (else the default model).
- [ ] **Step 4: Run them to see them pass;** run `pnpm typecheck`.
- [ ] **Step 5: Commit** `TOOL-448: Shifts page: groups, Queued, running, past and the morning brief`.

---

### Task 5: Settings > Shifts, Add to a shift, and shift links (renderer)

**Files:**
- Create: `src/renderer/ShiftSettings.tsx` (section in `SettingsPage.tsx`, after Schedule)
- Modify: `src/renderer/SettingsPage.tsx`, `src/renderer/composer/ComposerShell.tsx` and
  `src/renderer/composer/SessionComposer.tsx` (`onRunAsShift` becomes `onAddToShift`, label `Add to a shift`),
  `src/renderer/thread/ThreadView.tsx` (adds the item to Night shift with the box's text, or
  `Continue the work in this session` when empty, the thread's folder and run as source; the text leaves the box; a
  line under the box says `Added to Night shift` with a link to Shifts), `src/renderer/shifts/ShiftLinks.tsx`
  (`ShiftLine` and the thread strip read the new `ShiftLink`; no Take over), `src/renderer/agents/running.ts`,
  `src/renderer/agents/AgentRow.tsx`, `src/renderer/board/SessionCard.tsx`
- Test: `tests/renderer/ThreadView.test.tsx`, `tests/renderer/SessionComposer.test.tsx`, a new
  `tests/renderer/ShiftSettings.test.tsx`

**Interfaces:**
- Consumes: `ShiftSettings`, `parseShiftSettings`, `SHIFT_SETTINGS_KEY`, `nightWords`, `DefaultModelPicker`'s model and
  effort dropdowns, `useSettingsChoice`, `bridge.shifts.add`.
- Produces: `ShiftSettings` section `{ settings }`; `ThreadView`'s `shift` prop becomes
  `{ link: ShiftLink | null; onView(shiftRunId: string): void; onAdded(): void }`.

- [ ] **Step 1: Write the failing tests:** the section saves `{ nightTime, nightDays, model, effort, keepAwake }` as
  JSON under `shifts` on each change (time, a day toggled off, `Same as my default model`, a model, keep awake off);
  Add to a shift calls `bridge.shifts.add` with the box's text and the thread's folder and run id, groupId `'night'`,
  and empties the box; a worker session's thread shows `Night shift: Working` with a link.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** Copy: `Night shift` row (a time field and seven day toggles), `Model` row (`Same as my
  default model` first), `Keep this Mac awake while a shift runs`, and the note `Shifts start while Orbit is running,
  also with its window closed.`
- [ ] **Step 4: Run them to see them pass;** run `pnpm typecheck`.
- [ ] **Step 5: Commit** `TOOL-448: Settings > Shifts, Add to a shift, shift links`.

---

### Task 6: Integration, look and gate (lead)

- [ ] Merge both sides, `pnpm typecheck && node --run test` green.
- [ ] Fixture preview screenshots of the Shifts page (light and dark), a brief, Settings > Shifts, and the thread
  button, compared against the spec's sketch and the Tasks page.
- [ ] One real run in a temp repo on an isolated data root (`ORBIT_HOME=$(mktemp -d)`): add an item, Start now, its
  session works in a worktree, its check runs, the brief shows it.
- [ ] /simplify, /code-review, /codex-review on `git diff main...HEAD`; ship with a release note.
