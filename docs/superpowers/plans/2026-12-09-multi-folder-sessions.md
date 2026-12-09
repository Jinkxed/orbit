# Extra folders per session, one shared composer: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session carries extra folders beyond its main one, added and removed from one shared composer that every
view (Board, Tasks, thread) uses, and handed to Claude, Codex and Gemini through their own mechanisms.

**Architecture:** Main owns validation and storage (`runs.extra_folders`, `task_groups.extra_folders`, setting
`tasks.extraFolders`); `configFor` puts the list on `RunConfig`, so every launch, resume and send carries the current
list and each adapter maps it natively. The renderer's `SessionComposer` stays the one prompt box, split by mode
(`start`, `reply`, new `tell`) over a shared shell, with one `FolderSet` control reused by `SendDialog`.

**Tech Stack:** Electron, React, TypeScript, node:sqlite, vitest (`node --run test`), the design system
`@orbit/design-system`.

**Spec:** `docs/superpowers/specs/2026-12-09-multi-folder-sessions-design.md` (read it first; this plan argues from it).

**Ticket:** TOOL-377. Commit messages start `TOOL-377:` and end with the repo's attribution line.

## Global Constraints

- Verification floor per task: `pnpm typecheck && node --run test -- <the task's test files>`; the whole
  `node --run test` before the gate. Never `pnpm test`.
- `EXTRA_FOLDERS_MAX = 8`.
- Refusal copy: a gone folder at send is exactly `Extra folder ${shown} is gone: remove it to send` (`shown` is the
  path from `~`).
- No em dashes in code comments, copy or commits. No new colors; design-system components and tokens only.
- Process starts in tests wait on the process (`waitUntil`, tests/processes.ts), no per-test timeouts.
- Live checks run against real CLIs in temp folders only (`pnpm test:live`, `ORBIT_LIVE=1`); scrub any captured CLI
  output before committing fixtures.
- Never launch Orbit through LaunchServices; UI checks use the fixture preview (vite + fixture bridge + Playwright).

## Review Focus

1. A folder chosen in the dialog that is a symlink to a protected or main folder: refused after `realpath`, with the
   refusal shown in the composer (Task 1 test `refuses a link to ~/.ssh`).
2. An extra folder deleted between turns: the send is refused with the exact copy and the chip shows missing; the
   message stays in the box (Task 2 test `refuses a send whose extra folder is gone`, Task 7 test
   `keeps the text when a send is refused for a gone folder`).
3. A folder removed while a Claude turn runs: the live child is not killed mid-turn; the next send relaunches without
   the flag (Task 3 test `relaunches after the turn when folders changed`).
4. Codex after a removal: the next turn can no longer write in the removed root (Task 4 live test).
5. Adding the same folder twice, or the main folder, from the `+` menu: no duplicate chip, a quiet refusal line (Task 7
   test `ignores a duplicate and refuses the main folder`).

---

### Task 1: Validation and storage

**Files:**
- Create: `src/shared/extraFolders.ts`, `src/main/extraFolders.ts`
- Modify: `src/main/store/schema.sql` (runs, task_groups), `src/main/store/db.ts` (`ADDED_RUN_COLUMNS` and the
  task_groups equivalent), `src/main/store/runs.ts` (`RunRow`, `toRun`, `NewRun`, `createRun`),
  `src/main/store/taskGroups.ts`, `src/shared/types.ts` (`Run`, `TaskGroup`)
- Test: `tests/main/extraFolders.test.ts`, `tests/main/store/runs.test.ts` (or the store test that covers `createRun`)

**Interfaces:**
- Produces (shared): `EXTRA_FOLDERS_MAX = 8`; `extraFolderGone(shown: string): string` (the refusal copy);
  `sameFolders(a: readonly string[], b: readonly string[]): boolean` (order-insensitive).
- Produces (main): `validateExtraFolders(main: string | null, folders: unknown, opts?: { home?: string }): Promise<string[]>`
  (`main` null for the Tasks list, which has no main folder) returns the cleaned list (realpaths, deduped, main's order kept) or throws an `Error` whose message is the refusal;
  `checkExtraFolders(folders: readonly string[], home?: string): Promise<void>` throws `extraFolderGone(...)` for the
  first missing or non-directory one.
- Produces (store): `Run.extraFolders: string[]`; `NewRun.extraFolders?: string[]`;
  `setRunExtraFolders(db, runId: string, folders: string[]): void`; `TaskGroup.extraFolders: string[]`;
  `setTaskGroupExtraFolders(db, groupId: string, folders: string[]): void`. Column value: JSON text, `NULL` for none;
  reads give `[]`.

- [ ] **Step 1: Write the failing tests** in `tests/main/extraFolders.test.ts` with temp folders: accepts two real
  folders and returns their realpaths; drops a duplicate; refuses the main folder, a folder inside main, a folder
  holding main, one inside another entry, a relative path, a path starting with `-`, the home folder and `/`
  (`tooBroad`), `~/.ssh` under a temp home (`isProtectedFolder`), `refuses a link to ~/.ssh` (symlink resolved first),
  a missing folder, a file, and a ninth folder. `checkExtraFolders` throws exactly
  `Extra folder ~/gone is gone: remove it to send` for a removed folder.
- [ ] **Step 2: Run** `node --run test -- tests/main/extraFolders.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3: Implement** both files. Reuse `tooBroad` (approvals/protocol.ts; export it if needed),
  `isProtectedFolder` (protectedPaths.ts) and `isInside` (whatever `tests/main/isInside.test.ts` covers).
- [ ] **Step 4: Add the columns and store functions;** a store test creates a run with `extraFolders`, reads it back,
  sets a new list, and reads `[]` from a run made without one. Same for a task group.
- [ ] **Step 5: Run** the two test files and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** `TOOL-377: validate and store extra folders`.

### Task 2: Sessions plumbing and IPC

**Files:**
- Modify: `src/shared/thread.ts` (`NewSession.extraFolders?`, `ChildDefaults.extraFolders`,
  `SessionThread.extraFolders`), `src/shared/types.ts` (`OutsideRow.extraFolders`, bridge `sessions.setExtraFolders`),
  `src/main/sessions.ts` (`parseNewSession`, `startSession`, `replyToSession` path, child defaults, thread data),
  `src/main/supervisor.ts` (`StartOptions.extraFolders`, `startRun`, `configFor`, `send`), `src/main/providers/types.ts`
  (`RunConfig.extraFolders?: string[]`, `ProviderAdapter.foldersChanged?(runId: string): void`),
  `src/main/ipc.ts`, `src/preload/index.ts`, `src/main/outside/file.ts` (rows carry `extraFolders`)
- Test: `tests/main/sessions.test.ts`, `tests/main/supervisor.test.ts`, `tests/main/ipc.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `RunConfig.extraFolders` (absent when none; absent for `tools: 'none'` runs);
  IPC `orbit:sessions:setExtraFolders(ref: SessionRef, folders: string[]) => Promise<string[]>` (the saved list);
  bridge `sessions.setExtraFolders`; `supervisor.extraFoldersChanged(runId)` calls the adapter's `foldersChanged`;
  `OutsideRow.extraFolders: string[]` and `SessionThread.extraFolders: string[]` (home-relative like `folder`);
  `ChildDefaults.extraFolders: string[]` (absolute, the top session's).

- [ ] **Step 1: Failing tests:** `startSession` with `extraFolders` stores them and the adapter's `start` config
  carries them; a reply's `resume` config carries the current list after `setExtraFolders`;
  `refuses a send whose extra folder is gone` (the reply rejects with the exact copy, no message recorded, the
  adapter's `send` not called); `setExtraFolders` on an outside session that is not a run rejects; a side session
  started through session tools gets no `extraFolders` even when its parent has some; the IPC rejects a non-array.
- [ ] **Step 2: Run** those files. Expected: FAIL.
- [ ] **Step 3: Implement.** `checkExtraFolders` runs in `send` before the message is accepted and in `launch`.
  `setExtraFolders` validates against the run's main folder, writes, then calls `supervisor.extraFoldersChanged`.
- [ ] **Step 4: Run** the files and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `TOOL-377: carry extra folders from start and reply to the adapters`.

### Task 3: Claude

**Files:**
- Modify: `src/main/providers/claude/args.ts` (`buildClaudeArgs`, `ClaudeLaunch`, `KeptClaudeChild`, `keptChildOf`,
  `KEPT_CHILD_FIELDS`, shape check, `argsRefusal`), `src/main/keeper/keeper.ts` (arg rebuild),
  `src/main/providers/claude/adapter.ts` (`Proc` records its folders; `launchStale`; `foldersChanged`)
- Test: `tests/main/providers/claude.args.test.ts`, `tests/main/providers/claude.keeper.test.ts`,
  `tests/main/providers/claude.test.ts`

**Interfaces:**
- Consumes: `RunConfig.extraFolders`, `sameFolders`.
- Produces: `ClaudeLaunch.extraFolders: string[]`; `KeptClaudeChild.extraFolders: string[]`.

- [ ] **Step 1: Failing tests:** args contain `--add-dir <skills>` then one `--add-dir <f>` per extra folder;
  `argsRefusal` refuses an extra folder starting with `-`; a kept child round-trips `extraFolders` through the keeper
  and a child record without the field reads as `[]`; `relaunches after the turn when folders changed` (fakeClaude:
  change the list mid-turn, the live process is not stopped until the turn ends, the next send spawns with the new
  flags); an unchanged list (reordered) does not relaunch.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.** `foldersChanged` marks the proc stale through the same path as `settingsStale`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `TOOL-377: Claude gets extra folders as --add-dir`.

### Task 4: Codex

**Files:**
- Modify: `src/main/providers/codex/adapter.ts` (`start` thread/start and thread/fork params, `resumeParams`,
  `startTurn`, `foldersChanged`, the per-thread last-sent roots)
- Test: `tests/main/providers/codex.test.ts`; `tests/live/codex.live.test.ts`

**Interfaces:**
- Consumes: `RunConfig.extraFolders`, `sameFolders`.
- Produces: nothing new outward.

- [ ] **Step 1: Failing tests** (fakeAppServer): `thread/start`, `thread/fork` and `thread/resume` carry
  `runtimeWorkspaceRoots: [main, ...extras]` when extras exist and omit it when none; the first `turn/start` after a
  list change carries the new `runtimeWorkspaceRoots`, later turns omit it; a list change while a turn runs applies on
  the next `turn/start`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Live test** in `tests/live/codex.live.test.ts` (temp main and extra folders): start with one extra
  folder, ask Codex to write `ok.txt` there, assert the file exists; remove the folder from the list, ask again for
  `again.txt`, assert it does not exist. If the removal assertion fails, implement the fallback the spec names
  (removal restarts the thread's app-server process and resumes with the new roots) and rerun until both pass. Record
  which path held in a comment beside `foldersChanged`.
- [ ] **Step 5: Run** unit and `pnpm test:live -- tests/live/codex.live.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `TOOL-377: Codex gets extra folders as runtime workspace roots`.

### Task 5: Gemini (agy) and terminal launches

**Files:**
- Modify: `src/main/providers/gemini/adapter.ts` (`sessionParams`, terminal launch args, `foldersChanged`),
  the Claude terminal handoff launch (find where the panel builds Claude's `--resume` args under `src/main/terminal/`)
- Test: `tests/main/providers/gemini.test.ts`, the terminal launch test under `tests/main/terminal/`;
  `tests/live/gemini.live.test.ts`

**Interfaces:**
- Consumes: `RunConfig.extraFolders`.

- [ ] **Step 1: Failing tests** (fakeAcpAgent): `session/new`, fork and `session/resume` send
  `additionalDirectories: [skillsDir, ...extras]`; the terminal launch for agy and Claude passes one `--add-dir` per
  extra folder.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Live test** in `tests/live/gemini.live.test.ts`: start with an extra folder holding `note.txt`, ask
  agy to read it, assert its content in the answer; then add a second folder mid-session and ask for a file there. If
  the mid-session read fails, `foldersChanged` restarts the agy process so the next send resumes with the new params
  (mirror Claude's stale path); rerun until it passes.
- [ ] **Step 5: Run** unit and live. Expected: PASS.
- [ ] **Step 6: Commit** `TOOL-377: Gemini and terminal launches get extra folders`.

### Task 6: `@` across folders

**Files:**
- Modify: `src/shared/commands.ts` (`CommandTarget` start form gains `extraFolders?: string[]`),
  `src/main/skills/catalog.ts` (`parseCommandTarget`), `src/main/sessions.ts` (`ResolvedTarget.extraFolders`),
  `src/main/ipc.ts` (`orbit:files:list`), `src/renderer/composer/useSlashMenu.ts` (`fileRow` description),
  `src/shared/files.ts` (if a helper for the merge belongs there)
- Test: `tests/main/files.test.ts`, `tests/main/ipc.test.ts`, `tests/renderer/SlashMenu.test.tsx`

**Interfaces:**
- Produces: `listSessionFiles(main: string, extras: readonly string[], max?: number): Promise<FileListing>` in
  `src/main/files.ts`: main's files relative, then each extra's as absolute paths, one shared `max`, `truncated` ORed.

- [ ] **Step 1: Failing tests:** with a cap of 3 and two folders of 2 files each, the listing holds main's 2 then 1
  absolute path and `truncated: true`; the IPC for a run with extras returns both; a row for an absolute path shows
  its folder's name as the description; picking it inserts the absolute path.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `TOOL-377: @ lists files from every folder of the session`.

### Task 7: The composer split, `FolderSet` and the `+` menu (Board and thread)

**Files:**
- Create: `src/renderer/composer/ComposerShell.tsx` (the shared box, moved out of `SessionComposer.tsx`),
  `src/renderer/composer/StartComposer.tsx`, `src/renderer/composer/ReplyComposer.tsx`,
  `src/renderer/composer/FolderSet.tsx` (chips plus the add menu rows), `src/renderer/composer/PlusMenu.tsx`
- Modify: `src/renderer/composer/SessionComposer.tsx` (the mode switch and exported types only),
  `src/renderer/composer/Attachments.tsx` (`AttachButton` becomes the `PlusMenu`'s "Attach files" row),
  `src/renderer/App.tsx`, `src/renderer/thread/ThreadView.tsx`, `src/renderer/fixtures/orbit.fixture.ts`
- Test: `tests/renderer/SessionComposer.test.tsx`, `tests/renderer/ThreadView.test.tsx`, `tests/renderer/attachments.test.tsx`

**Interfaces:**
- Consumes: bridge `sessions.setExtraFolders`, `sessions.folders`, `sessions.chooseFolder`; `ChildDefaults.extraFolders`;
  `SessionThread.extraFolders`.
- Produces: `FolderSet` props `{ main: string | null; extras: string[]; recent: string[]; missing?: ReadonlySet<string>;
  disabled?: boolean; onAdd(folder: string): void; onRemove(folder: string): void; onChoose(): Promise<string | null> }`;
  `PlusMenu` props `{ attachments: PendingAttachments; folders?: { recent: string[]; onAdd(folder: string): void;
  onChoose(): Promise<string | null> }; disabled?: boolean }` (no "Add folder" row without `folders`);
  `ComposerMode` `start` gains nothing (it holds extras internally; `NewSession.extraFolders` on send), `reply` gains
  `extraFolders: string[]` and `onSetExtraFolders(folders: string[]): Promise<string[]>`.

- [ ] **Step 1: Move code without changing behavior:** split `SessionComposer.tsx` into the files above. Run
  `node --run test -- tests/renderer/SessionComposer.test.tsx tests/renderer/ThreadView.test.tsx tests/renderer/attachments.test.tsx`.
  Expected: PASS unchanged. Commit `TOOL-377: split SessionComposer by mode`.
- [ ] **Step 2: Failing tests:** the `+` button opens a menu with "Attach files" and "Add folder"; "Add folder" lists
  recent folders and "Choose folder..."; picking one shows a chip named by `folderName` with the path as its title;
  the chip's remove drops it; on start, `onStart` receives `extraFolders`; in a reply, adding calls
  `onSetExtraFolders` with the new list and the chip reflects the returned list; a refusal from it shows as the
  composer's error line; `ignores a duplicate and refuses the main folder`;
  `keeps the text when a send is refused for a gone folder` and the chip shows missing; a child under a card starts
  with the parent's extras; the dot shows no "Add folder".
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** with design-system components (the removable tag, `MenuList` rows as `FolderPicker`
  builds them, `folderLabels`). Chips sit in the controls row under the text.
- [ ] **Step 5: Run** the three files and typecheck. Expected: PASS.
- [ ] **Step 6: Screenshot** Board and thread with two chips through the fixture preview; compare spacing with the
  existing pickers. Link the images in the report.
- [ ] **Step 7: Commit** `TOOL-377: add folders from the composer's + menu`.

### Task 8: `tell` mode replaces `TellBox`

**Files:**
- Create: `src/renderer/composer/TellComposer.tsx`
- Modify: `src/renderer/composer/SessionComposer.tsx` (mode `tell`), `src/renderer/foryou/ForYou.tsx`,
  `src/renderer/foryou/TellBox.tsx` (delete `TellBox`, keep `PausedLine` or move it beside `ForYou`),
  `src/main/foryou/runner.ts` (`tell(text, images)`), `src/main/ipc.ts` and `src/preload/index.ts`
  (`foryou.tell(text, images)`), `src/shared/types.ts`
- Test: `tests/renderer/ForYou.test.tsx`, `tests/main/foryou/runner.test.ts`, `tests/renderer/SessionComposer.test.tsx`

**Interfaces:**
- Produces: `ComposerMode` `{ kind: 'tell'; onTell(text: string, images: Attachment[]): Promise<{ reply: string | null }>;
  extraFolders: string[]; onSetExtraFolders(folders: string[]): Promise<unknown>; folders(): Promise<string[]>;
  chooseFolder(): Promise<string | null> }`; `TasksRunner.tell(text: string, images?: StoredAttachment[])`.
  IPC `orbit:foryou:extraFolders() => Promise<string[]>` and `orbit:foryou:setExtraFolders(folders: string[]) =>
  Promise<string[]>` (validated with `validateExtraFolders(null, ...)`, stored as the JSON setting `tasks.extraFolders`),
  bridged as `foryou.extraFolders` and `foryou.setExtraFolders`.

- [ ] **Step 1: Failing tests:** Tasks renders `SessionComposer` (no `Tell Tasks` input); Enter sends to `onTell` with
  text and images; the reply line shows the answer, "Sent." when null; while out it reads "Tasks is reading it"; a
  failure keeps the text and shows the error; no `/`, `!` or `@` menu opens; no model or permission picker; the `+`
  menu has "Add folder" and chips save `tasks.extraFolders`; the runner passes images to the adapter's send.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `TOOL-377: Tasks uses the shared composer`.

### Task 9: `SendDialog` and task-group sends

**Files:**
- Modify: `src/renderer/foryou/SendDialog.tsx` (shared `FolderSet` instead of `FolderPicker` alone),
  `src/shared/types.ts` (`SendRequest.extraFolders: string[]`), `src/main/taskGroups/index.ts` (`sendGroup`),
  `src/main/ipc.ts` (`orbit:tasks:setGroupExtraFolders`), `src/preload/index.ts`
- Test: `tests/renderer/SendDialog.test.tsx`, `tests/main/taskGroups/orchestrate.test.ts`

**Interfaces:**
- Consumes: `FolderSet`, `setTaskGroupExtraFolders`, `tasks.extraFolders`.

- [ ] **Step 1: Failing tests:** the dialog starts on the group's extras, else `tasks.extraFolders`; adding one saves it
  to the group; `sendGroup` starts each session with `extraFolders` validated against that task's own folder (a task
  whose folder equals an extra gets that extra dropped from its own list, not refused); a gone extra refuses that
  group's send with the exact copy before any session starts.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `TOOL-377: task sends start with the group's extra folders`.

### Task 10: "+N" on the card and thread header

**Files:**
- Modify: `src/renderer/board/SessionCard.tsx` (~272), `src/renderer/thread/ThreadView.tsx` (~710),
  `src/renderer/board/folders.ts` (a `folderSummary(folder: string, extras: readonly string[]): { label: string;
  title: string }` helper)
- Test: `tests/renderer/folders.test.ts`, `tests/renderer/Board.test.tsx`, `tests/renderer/ThreadView.test.tsx`

- [ ] **Step 1: Failing tests:** `folderSummary('~/orbit', ['~/section'])` is `{ label: 'orbit +1', title:
  '~/orbit\n~/section' }`; no extras gives the plain name; the card foot and thread header show the label with the
  title.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Screenshot the card and header through the fixture preview.
- [ ] **Step 5: Commit** `TOOL-377: show extra folders on the card and thread header`.

### Task 11: Claude live check and the whole suite

**Files:**
- Modify: `tests/live/claude.live.test.ts`

- [ ] **Step 1: Live test:** start Claude in a temp main folder with an extra folder holding `note.txt`; ask it to
  read it; assert the content. Add a second folder mid-session; ask for a file there; assert.
- [ ] **Step 2: Run** `pnpm test:live -- tests/live/claude.live.test.ts`. Expected: PASS.
- [ ] **Step 3: Run** `pnpm typecheck && node --run test`. Expected: all green.
- [ ] **Step 4: Commit** `TOOL-377: live check for Claude extra folders`.

## Order

Task 1, then Task 2. Then Tasks 3, 4, 5, 6 and 10 in parallel (separate files). Task 7 after 6. Tasks 8 and 9 after 7
(in parallel). Task 11 last.
