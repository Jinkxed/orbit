# Task groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Group Tasks (Auto or Manual), screen the Auto ones with a housekeeping eval, and send a group as one session per task gathered in a Home group; Tasks page full width.

**Architecture:** New SQLite tables (`task_groups`, `task_screens`, `task_sends`) and todo columns (`group_id`, `run_id`, `sent_at`) behind a store module; two new housekeeping tasks (`group_tasks`, `screen_tasks`); a main-side orchestrator that groups, screens and sends (via `startSession` and `makeGroup`/`joinGroup`); IPC and bridge in the existing todos pattern; the Tasks page reworked into a full-width page with group cards and a send dialog.

**Tech Stack:** TypeScript, Electron main (node:sqlite), React renderer with `@orbit/design-system`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-task-groups-design.md` (read it; section 5 "Settled after the builder check" overrides anything earlier in it).

## Global Constraints

- Verification floor per task: `pnpm typecheck && node --run test -- <files>`; the whole suite with `node --run test` before the gate. Never `pnpm test`.
- No em dashes in code, comments, copy or commits. No emojis.
- Copy (exact): tags `Auto`, `Manual`, `Ready`, `Needs detail`, `Only you`, `Not needed`, `Not screened`, `Sent`; buttons `Group similar`, `Screen and send`, `Use rewrite`, `Send N sessions` (`Send 1 session` for one); menu `Move to`, `New group...`, `No group`, `Rename`, `Dissolve`; header `Screened this week: X of Y ready`; folder state `Folder gone`; housekeeping off: `Group similar needs housekeeping (Settings > General)`.
- Auto means `origin = 'session'`; Manual means `origin = 'manual'`.
- Group name 1 to 60 characters (reuse `GROUP_LABEL_MAX` / `checkGroupLabel` from `src/shared/board.ts`).
- Screen calls: at most 10 tasks per call. Source turn excerpt in a sent session's first message: last 1,500 characters.
- Pass rate window 7 days, first screen per task.
- Soft delete only; `task_screens`, `task_sends` append-only (BEFORE UPDATE/DELETE triggers like `todo_events`).
- Design system tokens only: no grey fills, no left accent stripes, no colors outside tokens.
- Tests assert on content; a test that cannot fail is not a test. Real-process waits use `waitUntil` (tests/processes.ts), no per-test timeouts.

## Review Focus

1. A task closed, deleted or moved to another group while the send dialog is open: send must refuse that task (not open, or not in this group) and still send the rest, naming it.
2. A group of one ticked task: one session starts and no Home group is made (makeGroup needs two); the group card still shows "Sent: 1".
3. Housekeeping returns ids that are not open, are already grouped, or repeat across two proposed groups: dropped, never moving a grouped task, a task never in two groups.
4. Source folder under `<repo>/.claude/worktrees/<slug>/...` that is gone maps to `<repo>`; a gone folder outside worktrees reads `Folder gone` and uses the group folder; a group folder that is gone blocks only the tasks that need it.
5. The Home group from an earlier send was dissolved (fewer than two cards left): the next send makes a new one from the new sessions plus earlier sends' sessions still on Home in no other group, or none when under two.

Each is pinned by a test in the owning task below.

---

### Task 1: Store: task groups, todo group/send columns, screens and sends

**Files:**
- Modify: `src/main/store/schema.sql` (after `todo_inputs`), `src/main/store/db.ts` (added-columns list, the existing ALTER pattern near line 140)
- Modify: `src/shared/types.ts` (Todo, TodoPatch, new types), `src/main/store/todos.ts` (row, snapshot, toTodo, updateTodo, undoEvent)
- Create: `src/main/store/taskGroups.ts`
- Test: `tests/main/store/taskGroups.test.ts`, extend `tests/main/store/todos.test.ts`

**Interfaces:**
- Produces (shared types):
  ```ts
  export type ScreenVerdict = 'ready' | 'needs_detail' | 'human_only' | 'not_needed'
  export interface TaskScreen { id: string; verdict: ScreenVerdict; reason: string; rewrite: string | null; at: string }
  export interface TaskGroup { id: string; name: string; folder: string | null; createdBy: 'chad' | 'housekeeping'; createdAt: string; boardGroupId: string | null }
  // Todo gains:
  groupId: string | null
  sent: { runId: string; at: string } | null
  /** Latest screen, only when it is newer than the todo's last text edit; null otherwise. */
  screen: TaskScreen | null
  // TodoPatch gains groupId (Partial<Pick<NewTodo,...>> & { groupId?: string | null })
  ```
- Produces (store, `src/main/store/taskGroups.ts`):
  - `listTaskGroups(db): TaskGroup[]` (live, oldest first)
  - `createTaskGroup(db, input: { name: string; folder?: string | null; by: 'chad' | 'housekeeping'; batchId?: string | null }): TaskGroup`
  - `renameTaskGroup(db, id: string, name: string): void` (also `renameGroup` on its live Home group)
  - `setTaskGroupFolder(db, id: string, folder: string | null): void`
  - `dissolveTaskGroup(db, id: string, by: TodoActor): string` (soft delete; each member todo moved to no group with one batch id; returns the batch id)
  - `moveTodo(db, todoId: string, groupId: string | null, by: TodoActor, batchId?: string | null): boolean` (via `updateTodo` with `groupId`)
  - `undoBatch(db, batchId: string): boolean` (reverses every todo event in the batch, newest first, and soft-deletes groups created with that batch id)
  - `recordScreen(db, todoId: string, s: { verdict: ScreenVerdict; reason: string; rewrite: string | null; backend: string; model: string }): TaskScreen`
  - `recordSend(db, todoId: string, decision: 'sent' | 'held', runId: string | null, screenId: string | null): void` (on `sent`, also sets `todos.run_id`, `sent_at`)
  - `passRate(db, now: number): { ready: number; screened: number }` (first screen per todo with `at >= now - 7 days`)
  - `setBoardGroup(db, taskGroupId: string, boardGroupId: string | null): void`
- `task_groups` also stores `batch_id` (the batch that created it, for undoBatch).

- [ ] **Step 1: Write failing tests** in `tests/main/store/taskGroups.test.ts`:
  - `createTaskGroup` trims and refuses `''` and 61 characters; `listTaskGroups` omits a dissolved one.
  - `moveTodo` writes an `edited` event whose `before.groupId` is the old group; `undoEvent` on it moves the todo back.
  - `dissolveTaskGroup` sets `deleted_at`, every member `groupId` null, and `undoBatch(returned)` restores the members and lists the group again (its `deleted_at` back to null).
  - `undoBatch` on a batch from `createTaskGroup(..., batchId)` + `moveTodo(..., batchId)` x2: both todos back to null group and the group no longer listed.
  - `recordScreen` then `UPDATE task_screens` throws `append-only`; same for `task_sends` DELETE.
  - `passRate`: todo A screened `needs_detail` then `ready` counts as not ready (first screen); todo B screened 8 days ago is outside; todo C `ready`: result `{ ready: 1, screened: 2 }`.
  - `listTodos` returns `screen` for a todo screened after its last text edit, and `screen: null` after an `updateTodo` text change.
  - `recordSend(..., 'sent', 'run-1', ...)` makes `listTodos` show `sent.runId === 'run-1'`.
- [ ] **Step 2: Run** `node --run test -- tests/main/store/taskGroups.test.ts tests/main/store/todos.test.ts`; expect failures on missing module/columns.
- [ ] **Step 3: Implement** schema, columns, types and the store functions above. `Snapshot` gains `groupId`; `undoEvent`'s UPDATE writes `group_id`. A group id passed to `updateTodo` must name a live task group (refuse by name, like `checkGoal`).
- [ ] **Step 4: Run** the two files plus `pnpm typecheck`; expect PASS (fix every compile error the new `Todo` fields cause in fixtures and tests by adding the fields, not by loosening types).
- [ ] **Step 5: Commit** `feat(tasks): task groups, screens and sends store (TOOL-69)`.

### Task 2: Housekeeping tasks `group_tasks` and `screen_tasks`

**Files:**
- Modify: `src/main/housekeeping/types.ts` (`HousekeepingTask` union, output types), `src/main/housekeeping/prompts.ts` (`TASKS`)
- Create: `src/main/taskGroups/plan.ts` (pure)
- Test: `tests/main/housekeeping/taskPrompts.test.ts`, `tests/main/taskGroups/plan.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface GroupTasksOutput { groups: { name: string; ids: string[]; existing: string | null }[] }
  export interface ScreenTasksOutput { verdicts: { id: string; verdict: ScreenVerdict; reason: string; rewrite: string | null }[] }
  // plan.ts
  export interface GroupInputTask { id: string; text: string; auto: boolean; source: string | null; folder: string | null }
  export function groupTasksInput(tasks: GroupInputTask[], groups: { id: string; name: string }[]): string // JSON
  export function planGrouping(out: GroupTasksOutput, ungroupedOpen: Set<string>, groups: { id: string; name: string }[]):
    { create: { name: string; ids: string[] }[]; join: { groupId: string; ids: string[] }[] }
  export interface ScreenInputTask { id: string; text: string; source: string | null; folder: string | null; turn: string | null }
  export function screenChunks(tasks: ScreenInputTask[]): ScreenInputTask[][] // at most 10 each
  export function screenTasksInput(tasks: ScreenInputTask[]): string // JSON
  export function acceptVerdicts(out: ScreenTasksOutput, asked: Set<string>): ScreenTasksOutput['verdicts'] // unknown/duplicate ids dropped; rewrite kept only for needs_detail
  ```
- Prompt content (screen): an agent working alone in the task's folder; `ready` it could do now; `needs_detail` with a rewrite that would make it ready; `human_only` a call, device check or decision only the person can make; `not_needed` the source turn shows it done, or it restates the agent's own step. `reason` one sentence, at most 140 characters. Group prompt: group tasks that one person would naturally do together (same feature, repo or theme); names 1 to 60 characters; `existing` is an existing group's name to add to, else null; leave a task out when it fits nowhere; never put one task in two groups.
- Schemas strict (every property required, no extras), via the file's `strict` helper.

- [ ] **Step 1: Failing tests**: schema of each task has `additionalProperties: false` and `required` = all keys; `planGrouping` drops ids not in `ungroupedOpen`, drops an id's second appearance, drops groups left with fewer than 2 ids unless `existing` names a group (then 1 is fine), maps `existing` by name (case-folded) to `join`, truncates nothing but refuses a name over 60 by dropping that group; `screenChunks` of 23 gives sizes `[10, 10, 3]`; `acceptVerdicts` drops an id not asked and a second verdict for one id, and nulls `rewrite` on a `ready` verdict.
- [ ] **Step 2: Run** `node --run test -- tests/main/housekeeping/taskPrompts.test.ts tests/main/taskGroups/plan.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `pnpm typecheck`; PASS.
- [ ] **Step 5: Commit** `feat(tasks): group and screen housekeeping tasks (TOOL-69)`.

### Task 3: Orchestrator: group similar, screen, send

**Files:**
- Create: `src/main/taskGroups/folders.ts`, `src/main/taskGroups/index.ts`
- Test: `tests/main/taskGroups/folders.test.ts`, `tests/main/taskGroups/orchestrate.test.ts`

**Interfaces:**
- Consumes: Task 1 store, Task 2 plan/prompt functions, `startSession` (`src/main/sessions.ts`), `makeGroup`/`joinGroup`/`boardLayout` (`src/main/store/board.ts`), `GROUP_KEYS_MAX`, `sessionCardKey`/`runCardKey` helpers in `src/shared/board.ts`.
- Produces:
  ```ts
  // folders.ts
  export function worktreeRoot(folder: string): string | null // '<repo>' for '<repo>/.claude/worktrees/<slug>[/...]', else null
  export async function resolveTaskFolder(source: string | null, groupFolder: string | null, exists: (p: string) => Promise<boolean>):
    Promise<{ folder: string; from: 'source' | 'worktree-root' | 'group' } | { folder: null; reason: 'gone' | 'none' }>
  // index.ts
  export interface TaskGroupsDeps { db: DatabaseSync; housekeeper: () => Housekeeper | null; limit<T>(fn: () => Promise<T>): Promise<T>;
    sessions: SessionsDeps; exists?(p: string): Promise<boolean>; log?(m: string): void }
  export async function groupSimilar(deps): Promise<{ batchId: string | null; created: number; joined: number }>
  export async function screenGroup(deps, groupId: string): Promise<Record<string, TaskScreen | { error: string }>>
  export interface SendRequest { groupId: string; todoIds: string[]; held: string[]; folder: string | null;
    choice: { provider: Provider; model: string; effort: string | null; fast: boolean }; permissionProfile: PermissionProfile }
  export async function sendGroup(deps, req: SendRequest): Promise<{ started: { todoId: string; runId: string }[]; failed: { todoId: string; error: string }[]; boardGroupId: string | null }>
  export async function sendPreview(deps, groupId: string): Promise<{ todoId: string; folder: string | null; folderState: 'source' | 'worktree-root' | 'group' | 'gone' | 'none' }[]>
  export function firstMessage(task: { text: string; sourceTitle: string | null; sourceFolder: string | null; turn: string | null }): string
  ```
- Rules: housekeeping null throws `Group similar needs housekeeping (Settings > General)` (screen: per task `{ error: 'Not screened: housekeeping is off' }`). Screen only open Auto tasks of the group without a current `screen`; turn text from `todo_inputs.final_text` by `todos.source_turn` + source ref (null when empty). Group similar applies `planGrouping` in one batch (`createTaskGroup(..., by: 'housekeeping', batchId)` + `moveTodo(..., 'chad', batchId)`: Chad pressed the button). Send: refuse per task when not open, not in the group, or folder unresolved; `startSession` each with `firstMessage`; `recordSend` sent/held; then Home group: live `boardGroupId` → `joinGroup` each new `run:<id>` key; else collect new keys plus earlier `todos.run_id` cards of this group still on Home and in no group (via `boardLayout(db).groupOf` and run existence), `makeGroup` when 2 or more (cap at `GROUP_KEYS_MAX`), `setBoardGroup`.
- `firstMessage`: task text; blank line; `It came up in "<title>" (<folder>).` when known; blank line; `From that session's turn:` and the last 1,500 characters when `turn`; blank line; `When done, say so plainly in your final message.`

- [ ] **Step 1: Failing tests** (`folders.test.ts`): `worktreeRoot('/r/.claude/worktrees/x/src')` is `'/r'`; `'/r/src'` is null; `resolveTaskFolder` with a live source returns `source`; gone worktree source with live root returns `worktree-root`; gone non-worktree source with a group folder returns `group`; gone source and no group folder returns `{ folder: null, reason: 'gone' }`; no source and no group folder `reason: 'none'`.
- [ ] **Step 2: Failing tests** (`orchestrate.test.ts`, temp db, fake housekeeper returning fixed JSON, fake `startSession` via a stub supervisor as `tests/main/sessions.test.ts` does): groupSimilar creates groups and never moves an already-grouped todo; housekeeping null rejects with the exact copy; screenGroup skips Manual and already-screened todos and records one screen per Auto task, 23 Auto tasks make 3 calls; sendGroup with 3 ticked + 1 held starts 3 runs whose first messages contain the task text and `When done, say so plainly`, writes 3 `sent` and 1 `held` rows, makes one Home group labeled with the group name; a todo closed before send is in `failed` and the others start; a one-task send makes no Home group; Review Focus 5: dissolve the Home group, send again, a new Home group holds the new run plus the earlier still-ungrouped run.
- [ ] **Step 3: Run** `node --run test -- tests/main/taskGroups`; FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** again plus `pnpm typecheck`; PASS.
- [ ] **Step 6: Commit** `feat(tasks): group similar, screen and send (TOOL-69)`.

### Task 4: Tasks session feed: screened_out, for_tasks, inherited group

**Files:**
- Modify: `src/main/foryou/prompt.ts` (`batchMessage`, system prompt), `src/main/foryou/runner.ts` (pass the new data), `src/main/foryou/ops.ts` (add op group inheritance)
- Test: extend `tests/main/foryou/ops.test.ts`, `tests/main/foryou/runner.test.ts` or a prompt test

**Interfaces:**
- `batchMessage(openList, inputs, extra: { screenedOut: { text: string; verdict: ScreenVerdict; reason: string }[]; forTasks: Record<string, string[]> })`: adds top-level `screenedOut` (at most 10, newest first) and, per turn ending whose run some todo was sent to, `forTasks: [todo ids]`.
- System prompt gains two lines: `"screenedOut" lists recent tasks an independent check judged not worth sending, with why; do not add tasks like these.` and `A turn ending with "forTasks" comes from a session sent to do those todos; close the ones it shows done (propose for manual ones).`
- Store helper in `taskGroups.ts`: `recentScreenedOut(db, limit = 10)`, `tasksForRef(db, provider, nativeRef): string[]` (todos whose `run_id` is a run with that provider and native ref).
- ops add: when `from` names a turn ending whose provider and native ref belong to a run some todo was sent with, the created todo's `groupId` is that todo's group (if still live).

- [ ] **Step 1: Failing tests**: batchMessage JSON has `screenedOut` with the verdict and reason, capped at 10; a turn ending from a sent run carries `forTasks: ['t1']`, others have no key; an `add` from that turn lands in the sender's group; an `add` from an unrelated turn has `groupId: null`.
- [ ] **Step 2: Run** `node --run test -- tests/main/foryou`; FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again; PASS (existing foryou tests unchanged except call-site arity).
- [ ] **Step 5: Commit** `feat(tasks): feed screen verdicts and sent tasks to the Tasks session (TOOL-69)`.

### Task 5: IPC, bridge, renderer state, fixture bridge

**Files:**
- Modify: `src/main/ipc.ts` (todos block ~line 652), `src/main/app.ts` (deps: housekeeper source and `housekeeperJobs.limited`), `src/preload/*.ts` (the `todos` bridge), `src/shared/types.ts` (`OrbitBridge['tasks']`), `src/renderer/state/useOrbit.ts`, `src/renderer/fixtures/goals.fixture.ts`
- Test: extend `tests/main/ipc.test.ts`, `tests/renderer/fixtures.todos.test.ts`

**Interfaces:**
- `OrbitBridge['tasks']`:
  ```ts
  groups(): Promise<{ groups: TaskGroup[]; passRate: { ready: number; screened: number } }>
  createGroup(name: string): Promise<TaskGroup>
  renameGroup(id: string, name: string): Promise<void>
  setGroupFolder(id: string, folder: string | null): Promise<void>
  dissolveGroup(id: string): Promise<string>          // batch id, for Undo
  move(todoId: string, groupId: string | null): Promise<void>
  groupSimilar(): Promise<{ batchId: string | null; created: number; joined: number }>
  undoBatch(batchId: string): Promise<void>
  screen(groupId: string): Promise<Record<string, TaskScreen | { error: string }>>
  sendPreview(groupId: string): Promise<{ todoId: string; folder: string | null; folderState: string }[]>
  send(req: SendRequest): Promise<{ started: { todoId: string; runId: string }[]; failed: { todoId: string; error: string }[]; boardGroupId: string | null }>
  ```
- Channels `orbit:tasks:<name>`; every write broadcasts `{ kind: 'todos' }` (send also `{ kind: 'board' }` and `{ kind: 'sessions' }`). Inputs validated in main (ids, name via `checkGroupLabel`, SendRequest via `parseNewSession`'s checks on a synthesized input).
- `useOrbit` exposes `taskGroups`, `passRate` (reloaded on `todos` events) and one function per bridge method.
- Fixture bridge implements every method in memory (screen returns `ready` for even-length texts, `needs_detail` with rewrite `"<text> (in src/)"` otherwise; send returns fake run ids) so the preview shows every state.

- [ ] **Step 1: Failing tests**: ipc `orbit:tasks:createGroup` with `''` rejects `Invalid group label`; `move` broadcasts `todos`; `send` with an unknown model rejects before any run starts; fixture bridge `groupSimilar` then `undoBatch` restores the list.
- [ ] **Step 2: Run** `node --run test -- tests/main/ipc.test.ts tests/renderer/fixtures.todos.test.ts`; FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `pnpm typecheck`; PASS.
- [ ] **Step 5: Commit** `feat(tasks): task group IPC and bridge (TOOL-69)`.

### Task 6: Tasks page: full width, group cards, labels, Move to, Group similar

**Files:**
- Modify: `src/renderer/foryou/ForYou.tsx`, `ForYou.module.css`, `TodoRow.tsx`, `src/renderer/App.tsx` (props; Open on Home sets `boardFocus` to `group:<boardGroupId>` and selects Home)
- Create: `src/renderer/foryou/GroupCard.tsx` (task group card; name it `TaskGroupCard` to avoid the board's `GroupCard`)
- Test: extend `tests/renderer/ForYou.test.tsx`

**Interfaces:**
- Consumes: Task 5 bridge via props `taskGroups`, `passRate`, and callbacks; frontend-design skill for the card and grid.
- `.page`: no `max-width`; grid `.groups { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: var(--padding-xl) }`; cards on the board's card surface tokens (read `Board.module.css` card classes and reuse them).
- Row: `Auto`/`Manual` `Tag` after the text; Auto with `screen` shows the verdict tag with `reason` in `HoverTooltip`; `sent` shows `Sent` and the run's title as a button opening its thread (`sessionView` of the run).
- Card foot: `Screen and send` while it has open unsent tasks; `Sent: N` and `Open on Home` when `boardGroupId` is live (Open on Home only then).
- Group similar: header button; while running it reads `Grouping...`; result line `Made N groups, added M tasks.` with `Undo` (calls `undoBatch`), errors inline with role alert.
- Due and Open sections list only `groupId === null` todos.

- [ ] **Step 1: Failing tests**: an Auto todo row has text `Auto`, a manual one `Manual`; a grouped todo shows inside its group card and not under Open; `Move to` > `New group...` asks a name and calls `createGroup` then `move`; `Group similar` click calls the bridge and shows `Made 2 groups, added 5 tasks.` and `Undo` calls `undoBatch` with the batch id; housekeeping-off rejection shows the exact copy; header shows `Screened this week: 18 of 25 ready` and nothing when `screened === 0`; `Open on Home` absent when `boardGroupId` is null.
- [ ] **Step 2: Run** `node --run test -- tests/renderer/ForYou.test.tsx`; FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `pnpm typecheck`; PASS.
- [ ] **Step 5: Commit** `feat(tasks): full-width Tasks page with group cards (TOOL-69)`.

### Task 7: Screen and send dialog

**Files:**
- Create: `src/renderer/foryou/SendDialog.tsx` (+ `.module.css` only if `dialog.module.css` falls short)
- Modify: `src/renderer/foryou/GroupCard.tsx` (open it)
- Test: `tests/renderer/SendDialog.test.tsx`

**Interfaces:**
- Props: `group: TaskGroup`, `todos: Todo[]` (the group's open unsent ones), `choice` and `permissionProfile` (from `newSessionChoice(preferred)` and the `composer.permission` setting, read as the Home composer does), `onScreen`, `onPreview`, `onSend`, `onUpdate` (Use rewrite), `chooseFolder`, `onClose`.
- On open: calls `onScreen(group.id)` and `onPreview(group.id)`; rows show verdicts as they land (`Screening...` until then).
- Ticks: Manual ticked; Auto ticked only on `ready`; `Not screened: <why>` unticked. `Use rewrite` calls `onUpdate(id, { text: rewrite })` and ticks it.
- Agent line: `<Provider> · <model label> · <effort>` (use `PROVIDER_LABEL` and the model catalog's label) and `(your default)`.
- Folder: per row from preview (`Folder gone` in the needs-you color); one group folder picker (Dropdown of recent folders + Choose...) shown when any row needs it, saving via `setGroupFolder`.
- Send button `Send N sessions`, disabled at 0 or while a ticked row has no folder; result: failures listed by task text with their error, dialog stays open; all started closes it.

- [ ] **Step 1: Failing tests**: verdict ticks as above; `Use rewrite` calls onUpdate and ticks; a row with `folderState: 'gone'` and no group folder disables Send with that row ticked; Send passes `todoIds` ticked and `held` unticked; a partial failure shows the failed task's text and error.
- [ ] **Step 2: Run** `node --run test -- tests/renderer/SendDialog.test.tsx`; FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `pnpm typecheck`; PASS.
- [ ] **Step 5: Commit** `feat(tasks): screen and send dialog (TOOL-69)`.

### Task 8: Look at it, then the whole suite

- [ ] Fixture preview (memory: renderer fixture preview via vite + fixture bridge + Playwright on installed Chrome): seed 3 groups (one sent with a live Home group), ungrouped Due/Open, mixed Auto/Manual with each verdict; screenshot the Tasks page at 1600px and 1100px wide, the send dialog, and Home focused on the group card. Compare spacing and type against Home's cards.
- [ ] `pnpm typecheck && node --run test`; all green.
- [ ] Commit any fixture seed changes: `test(tasks): fixture preview for task groups (TOOL-69)`.
