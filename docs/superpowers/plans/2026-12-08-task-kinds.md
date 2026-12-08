# Task kinds Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every task is `yours`, `agent` or `check`, and each kind shows in its own place: Yours on top of Tasks, agent work in a collapsed Agent backlog, checks on their session's card and in a collapsed Checks section.

**Architecture:** A `kind` column on `todos` set by the Tasks session's add op (and a one-time housekeeping relabel of open tasks). The renderer splits the list by kind; board rows carry their session's open checks; main closes checks when their session is marked done or they go stale; the dot gets a note for new agent work.

**Tech Stack:** TypeScript, Electron, node:sqlite, React, vitest.

**Spec:** `docs/superpowers/specs/2026-12-08-task-kinds-design.md`

## Global Constraints

- Kinds are exactly `yours | agent | check`; the default is `yours`.
- A check goes stale 7 days after `kind_at` (`CHECK_STALE_MS = 7 * 24 * 60 * 60_000`).
- Close reasons: `session marked done`, `stale`, or the Tasks session's own `why`.
- Orbit files no tracker tickets and writes to no tracker.
- New columns come through `addMissingColumns` in `src/main/store/db.ts` and in `schema.sql`'s CREATE TABLE.
- Verification floor: `pnpm typecheck && node --run test -- <files>`; the full suite (`node --run test`) runs once before the gate.
- Copy follows AGENTS.md voice: plain words, no em dashes.

## Review Focus

1. A resumed Tasks session started under the old prompt replies with adds that have no `kind`: they must not all be dropped. The session rotates when the prompt version changes (Task 2).
2. Housekeeping is off or fails during the relabel: tasks stay `yours`, nothing crashes, and the pass runs again next launch, not in a loop (Task 3).
3. Undo of a kind change restores the old kind and the old group (Task 1).
4. Marking one session on a card done closes only that session's checks, not its side sessions' (Task 5).
5. Dragging a task onto a group of another kind is refused, not silently changing its kind (Task 1 store, Task 4 UI).

---

### Task 1: Kind in the store and shared types

**Files:**
- Modify: `src/main/store/schema.sql` (todos, todo_events, for_you_session), `src/main/store/db.ts:229-245`, `src/main/store/todos.ts`, `src/main/store/taskGroups.ts:129`, `src/shared/types.ts`, `src/shared/todos.ts`, `src/main/ipc.ts:817` (`parseTodoPatch` accepts `kind`)
- Test: `tests/main/store/todos.test.ts`, `tests/main/store/taskGroups.test.ts`, `tests/shared/todos.test.ts`

**Interfaces:**
- Produces:
  - `export const TODO_KINDS = ['yours', 'agent', 'check'] as const; export type TodoKind` in `src/shared/types.ts`
  - `Todo.kind: TodoKind`, `Todo.closeWhy: string | null` (the why of its latest close event)
  - `TodoPatch` gains `kind?: TodoKind`; `CreateTodoInput` gains `kind?: TodoKind` (default `'yours'`)
  - `updateTodo(db, id, patch, by, batchId?)`: a `kind` change sets `kind_at = Date.now()` and clears `group_id`; returns false when nothing changed
  - `closeTodo(db, id, by, kind, batchId?, why?: string | null)`; `record` stores `why`
  - `moveTodo` throws `Error('A task can only join a group of its own kind')` when the group has open members of another kind
  - `openChecks(db): Map<string, { id: string; text: string }[]>` keyed by `sessionRefKey(provider, nativeRef)` (from `src/main/outside/file.ts`)
  - `sourcelessChecks` are simply open checks with null source (no new function)
  - `closeChecksForSession(db, provider, nativeRef, why): number` (closed by `for_you`, kind `'closed'`)
  - `closeStaleChecks(db, now, maxAgeMs = CHECK_STALE_MS): number` (why `'stale'`)
  - `CHECK_STALE_MS` exported from `src/shared/todos.ts`
  - `SessionRow.checks?: { id: string; text: string }[]` in `src/shared/types.ts` (populated by Task 5)
  - `ForYouOp` add gains `kind: TodoKind`; edit gains `kind?: TodoKind` (used by Task 2)
  - `for_you_session.prompt_version INTEGER` column (used by Task 2)

- [ ] **Step 1: Write failing tests** in `todos.test.ts`: `createTodo` defaults kind to `'yours'` and stores `'check'` when given; `updateTodo({kind:'agent'})` sets kind, `kind_at`, clears `groupId`, records `edited`, and `undoEvent` restores kind `'yours'` and the old group; `closeTodo(..., 'closed', null, 'stale')` gives `closeWhy === 'stale'`; `closeStaleChecks(db, now)` closes a check whose `kind_at` is 8 days old and leaves one at 6 days and every `yours` task; `closeChecksForSession` closes only checks of that provider+ref. In `taskGroups.test.ts`: `moveTodo` of a `yours` task into a group holding an open `agent` task throws the message above.
- [ ] **Step 2: Run** `node --run test -- tests/main/store/todos.test.ts tests/main/store/taskGroups.test.ts` and see them fail.
- [ ] **Step 3: Implement.** Columns: `kind TEXT NOT NULL DEFAULT 'yours' CHECK (kind IN ('yours','agent','check'))`, `kind_at INTEGER`, `todo_events.why TEXT`, `for_you_session.prompt_version INTEGER`; `CREATE INDEX IF NOT EXISTS idx_todos_kind ON todos(kind, state)` after the addMissingColumns calls. `Snapshot` gains `kind` and `kindAt` so undo restores them. `kind_at` is set at create time too.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; both pass.
- [ ] **Step 5: Commit** `TOOL-368: kind, kind_at and close reasons in the todos store`.

### Task 2: The Tasks session labels every add

**Files:**
- Modify: `src/main/foryou/prompt.ts`, `src/main/foryou/ops.ts`, `src/main/foryou/runner.ts:398-405` (rotation), `src/renderer/foryou/ForYou.tsx:426` (`describe()` names the kind of a suggested add)
- Test: `tests/main/foryou/ops.test.ts`, the runner's existing test file (find it with `grep -rl ForYouRunner tests`)

**Interfaces:**
- Consumes: Task 1's `TodoKind`, `ForYouOp`, `CreateTodoInput.kind`, `closeTodo(..., why)`, `for_you_session.prompt_version`
- Produces: `export const FOR_YOU_PROMPT_VERSION = 2` in `prompt.ts`

- [ ] **Step 1: Failing tests.** `validateOps`: an add with `kind:'check'` is valid and `applyBatch` creates a todo with kind `'check'`; an add with no kind or `kind:'urgent'` is dropped with why naming the kind; a Tell add (`fromChad`) with no kind becomes `'yours'`; an edit with `kind:'agent'` changes the kind; a close op's `why` is stored (`closeWhy`). Runner: a stored session row whose `prompt_version` is null or 1 is retired before the next exchange and a fresh one is seeded, and new rows store `FOR_YOU_PROMPT_VERSION`.
- [ ] **Step 2: Run** them and see them fail.
- [ ] **Step 3: Implement.** The system prompt defines the kinds in role-neutral words: `yours` needs the person (a promise to someone, a decision, a call, a deliverable they own); `agent` is work an agent could do later in a session; `check` only confirms a change (try, look at, verify). It says to merge and close within a kind, and that `openEntries` now carry `kind`. The output contract's add line becomes `{ "op": "add", "text": "...", "kind": "yours|agent|check", "due": ..., "from": ... }` and the edit line gains `"kind"`.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; pass.
- [ ] **Step 5: Commit** `TOOL-368: the Tasks session labels each task's kind`.

### Task 3: Relabel open tasks once, and group within a kind

**Files:**
- Create: `src/main/foryou/relabel.ts`
- Modify: `src/main/housekeeping/types.ts:12` (add `'kind_tasks'`), `src/main/housekeeping/prompts.ts` (prompt, schema, parse case), `src/main/taskGroups/index.ts:97` (`groupSimilar(deps, kind)`), `src/main/store/todos.ts` (`ungroupedOpenTodos(db, kind)`), `src/main/ipc.ts:860` (`orbit:tasks:groupSimilar` takes a kind), `src/preload/index.ts`, `src/shared/types.ts` (bridge signature), `src/main/app.ts` (run the relabel once after launch)
- Test: `tests/main/foryou/relabel.test.ts`, `tests/main/taskGroups/*.test.ts` (find the groupSimilar test)

**Interfaces:**
- Consumes: Task 1's `updateTodo` with `kind`
- Produces: `export async function relabelKinds(deps: { db: DatabaseSync; housekeeper: () => Housekeeper | null }): Promise<'done' | 'skipped' | 'failed'>`; setting key `TASKS_KINDS_LABELED_KEY = 'tasks.kinds.labeled'` in `src/shared/foryou.ts`; bridge `tasks.groupSimilar(kind: TodoKind)`

- [ ] **Step 1: Failing tests.** With a fake housekeeper returning `{tasks:[{id, kind}]}`: open session tasks get those kinds in one batch (one `batch_id`), `undoBatch` reverses it, manual tasks stay `yours`, a non-`yours` task leaves its group, the setting is written, and a second call returns `'skipped'` without calling the housekeeper. A housekeeper that throws (including `HousekeepingOffError`) returns `'failed'`, changes nothing, and leaves the setting unset. An id the housekeeper invents is ignored. `groupSimilar(deps, 'agent')` sends only open agent tasks.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement.** Chunks of 40 tasks (`{id, text, source title}` each); the prompt carries the same kind definitions as Task 2 (import one shared definition string from `prompt.ts` so the two never drift). Apply all chunks, then write the setting. A failed chunk stops the pass (`'failed'`); applied chunks stay. `app.ts` calls it once, after the housekeeper is ready, and logs the outcome.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; pass.
- [ ] **Step 5: Commit** `TOOL-368: relabel open tasks once; Group similar within a kind`.

### Task 4: The Tasks page by kind

**Files:**
- Modify: `src/renderer/foryou/ForYou.tsx`, `src/renderer/foryou/TodoRow.tsx` (More menu: Move to Yours / Agent backlog / Checks), `src/renderer/foryou/useTaskDrag.ts` (no drop across kinds), `src/renderer/foryou/ForYou.module.css`, `src/shared/todos.ts` (`sectionTodos` takes Yours only; new `checksBySession(todos)`)
- Test: `tests/renderer/ForYou.test.tsx`, `tests/shared/todos.test.ts`

**Interfaces:**
- Consumes: Task 1's `Todo.kind`, `Todo.closeWhy`, `TodoPatch.kind`; Task 3's `tasks.groupSimilar(kind)`
- Produces: `checksBySession(todos: Todo[]): { key: string; title: string | null; source: Todo['source']; checks: Todo[] }[]` (no-source checks last under key `'none'`)

- [ ] **Step 1: Failing tests.** Due/Open show only `yours`; "Agent backlog (2)" is a collapsed section that opens to list agent tasks with Play; "Checks (3)" is collapsed and opens to checks grouped under their session titles, with a "No session" group last; More > Move to Agent backlog calls `onUpdate(id, {kind:'agent'})`; Group similar in the Agent backlog calls `groupSimilar('agent')`; Done this week shows `closeWhy` ("stale", "session marked done"); a group card shows in the section of its tasks' kind. Sections with nothing in them render nothing.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** with the existing section, group card and row components; collapsed state uses the same pattern as Done this week. Then check the page in the renderer fixture preview (memory: vite + fixture bridge + Playwright on installed Chrome) with a fixture holding all three kinds, and screenshot it.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; pass.
- [ ] **Step 5: Commit** `TOOL-368: Tasks page shows Yours, a collapsed Agent backlog and Checks`.

### Task 5: Checks on board cards, closed by done and by age

**Files:**
- Create: `src/renderer/board/ChecksChip.tsx`
- Modify: `src/main/sessions.ts:962,1020`, `src/main/outside/file.ts:208,274` (a `checksField` beside `ticketsField`), `src/renderer/board/SessionCard.tsx:270` (chip in the foot meta line, also the compact variant), `src/main/app.ts` (sweep on launch and every 6 hours; on a todos change, broadcast row data), the path that sets `marked_done_at` (call `closeChecksForSession` for that session)
- Test: `tests/main/sessions*.test.ts` or `tests/main/outside/file.test.ts` (wherever `ticketsField` rows are tested), `tests/renderer/board/ChecksChip.test.tsx`, a done-path test

**Interfaces:**
- Consumes: Task 1's `openChecks`, `closeChecksForSession`, `closeStaleChecks`, `SessionRow.checks`; bridge `todos.close(id)` and `todos.dismiss` as they exist (`orbit:todos:close`)
- Produces: `ChecksChip({ checks, onClose, onDismiss })`

- [ ] **Step 1: Failing tests.** A row for a session with two open checks has `checks` of length 2, a row without none has no `checks` key; marking that session done closes its checks with why `session marked done` and leaves its side session's checks open; `ChecksChip` renders "2 checks", its hover lists both texts, and its menu's tick calls `onClose(id)`; no chip renders for zero checks.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement**, modeled on `TicketChip`'s face, hover and menu. Check a card with checks in the fixture preview and screenshot it.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; pass.
- [ ] **Step 5: Commit** `TOOL-368: checks on their session's card; closed when it is done or stale`.

### Task 6: The dot hears about new agent work

**Files:**
- Modify: `src/main/dot/updates.ts`, `src/main/dot/wiring.ts`, `src/renderer/SupportedFeatures.tsx:88` (copy, only if it lists what the dot is told)
- Test: `tests/main/dot/updates.test.ts`

**Interfaces:**
- Consumes: Task 1's `Todo.kind`
- Produces: `DotUpdatesDeps.agentWork(): { id: string; text: string }[]` (open agent tasks), reason `'agent'`, line `Agent work: "text"`

- [ ] **Step 1: Failing tests.** After the first read, a new open agent task is posted as `Agent work: "…"` after the quiet time; a task that closes before the post is dropped; tasks open at the first read are not posted; titles go through the existing sanitizer and cap.
- [ ] **Step 2: Run** and see them fail.
- [ ] **Step 3: Implement** with keys `agent:<todoId>`, checked on the existing `todos` change event.
- [ ] **Step 4: Run** the tests and `pnpm typecheck`; pass.
- [ ] **Step 5: Commit** `TOOL-368: the dot gets new agent work in its batched notes`.

## Execution order

Task 1 first (everything consumes it). Then Tasks 2, 3 and 6 in parallel (disjoint files). Then Tasks 4 and 5 in parallel (renderer Tasks page; board, sessions and app wiring). Implementers in the shared worktree do not commit; the controller reviews and commits each task.
