# Composer and Thread View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Tests first (superpowers:test-driven-development).

**Spec:** `docs/superpowers/specs/2026-11-30-composer-thread-view-design.md` (read it first).

**Contract (already written, do not change without saying so):** `src/shared/thread.ts` (SessionRef, Thread, ThreadItem, SessionThread, ReplyMode, NewSession), and in `src/shared/types.ts`: `Run.goalId: string | null`, `OutsideRow.kind`, `ChangeEvent` kinds `sessions` and `thread`, `OrbitBridge.sessions`.

## Global constraints

- Read only on every provider store (`~/.claude`, `~/.codex`, `~/Library/Application Support/Claude`); writes only through the CLIs.
- Tests use a temp `ORBIT_HOME` and never touch `~/Documents/orbit`. No live CLI calls in unit tests.
- No em dash characters anywhere. No grey fills, no left accent stripes, no cards inside cards; design-system components and tokens only (`@section/design-system`, `src/renderer/theme.css`).
- Comments in the repo's voice: say what a thing is and why, plainly.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Tasks

### T1. Goal-less runs in the store and supervisor (main)
Files: `src/main/store/{db.ts,schema.sql,runs.ts,external.ts}`, `src/main/supervisor.ts`, `src/main/outside/{file.ts,observe.ts}`, `src/main/{housekeeper-jobs.ts,compare.ts,ipc.ts}` (type fallout only), `tests/main/store/*`, `tests/main/supervisor.test.ts`, `tests/shared/outside.test.ts`.
1. Migration: rebuild `runs` and `steps` with nullable `goal_id` when the live table has it NOT NULL (PRAGMA foreign_keys OFF outside the transaction, copy, drop, rename, recreate indexes, `PRAGMA foreign_key_check` must be empty, foreign keys back ON). Idempotent. Add `runs.done_at INTEGER`. Update `schema.sql` for new databases. Test: an old-shape database with rows migrates, keeps every row and event, and accepts a null goal; running migrate twice is a no-op.
2. `createStepAndRun` accepts `goalId: null`. `Run.goalId` null maps through. `setRunDone(runId, done)`, `fileLooseRun(runId, goalId)` (moves run and step; refuses a run that has a goal), `looseRunRows(db, home, sources)` producing `OutsideRow` with `kind: 'run'` per spec 4.1 (needsYou = open pending; lastTurn in_progress while active; seenAt = output_seen_at; markedDoneAt = done_at; title = generated title else step instruction; opensIn: 'codex' for Codex runs with a native ref, else null; resumeCommand from `resumeCommand(run, nativeRef)` in `src/shared/runs.ts`). `outsideRows` sets `kind: 'outside'`.
3. Supervisor: `startRun(goalId: string | null, ...)`; with null the folder option is required and must exist; `permissionProfile` honored. The broadcast for a null-goal run sends `{ kind: 'sessions' }` instead of a goal broadcast (change the constructor's broadcast to take the run's goalId or null and let `index.ts` route it). Every other `run.goalId` use: a loose run skips goal-only work (handoffs, comparisons, artifacts scanning into a goal, decisions, goal search rows) and keeps housekeeping titles, update lines, recovery and For You inputs. Fix every typecheck error in `src/main`.
4. `fileOutsideSession(db, id, goalId: string | null, deps)`: null files it as a loose run (run origin external, observed until continued).
Done: `pnpm vitest run tests/main tests/shared` green, `tsc -p tsconfig.node.json` clean except errors owned by T2 or T3 files.

### T2. Thread reading and Claude forks (main, providers)
Files: `src/main/outside/sources/{types.ts,claude.ts,codex.ts}`, new `src/main/outside/thread/{claude.ts,codex.ts}` (or alongside the history readers), `src/main/providers/claude/adapter.ts`, `src/main/providers/types.ts`, `tests/main/outside/**`, `tests/main/providers/**`, fixtures under `tests/fixtures/{claude,codex}`.
1. `SessionSource.readThread(nativeRef): Promise<Thread | null>` and `recordPath(nativeRef): Promise<string | null>`. Read the last 2 MB (`truncated` when the file is larger). Claude transcript: user entries whose content is a string or text blocks (skip tool_result-only content, `isMeta`, `isSidechain`, compact summaries, and the CLI's interrupt marker lines as user text); assistant text blocks; assistant `tool_use` blocks become tool calls (summary via `firstTargetString(input, TOOL_TARGET_KEYS)` from `src/shared/toolTarget.ts`, one line, capped 200 chars). Slash-command wrapper tags read as `/cmd args` (reuse `outsideLine`). Codex rollout (`src/main/providers/codex/rollout.ts` finds the file): `response_item` user and assistant messages (skip developer/system and environment-context user items), `function_call`, `custom_tool_call`, `local_shell_call` as tool calls (summary from parsed arguments: command, path). Consecutive tool calls between texts group into one `tools` item. Ids stable across re-reads (line offset or the record's uuid).
2. Claude adapter fork: `RunConfig.forkFrom?: string`. `start()` with `forkFrom` builds `--resume <forkFrom> --fork-session --session-id <new>` (verified live: the fork carries the history under the chosen id). Test the argv.
3. Fixture-based tests for both parsers covering: text, tool grouping, skipped entries, truncation flag, missing file returns null.
Done: `pnpm vitest run tests/main/outside tests/main/providers` green.

### T3. Sessions service and IPC (main, preload), after T1 and T2
Files: new `src/main/sessions.ts`, `src/main/ipc.ts`, `src/main/index.ts`, `src/preload/index.ts`, `tests/main/sessions.test.ts`, `tests/main/ipc.test.ts`.
1. `sessions.list` = `looseRunRows`. `sessions.start` validates input (provider, known model via `findModel`, folder exists and is absolute, profile) and calls `startRun(null, ...)`.
2. `sessions.thread(ref)` builds `SessionThread`: outside ref reads the external session and its source's `readThread`; run ref reads the run, its pending (`openPending`), and the thread from the run's provider record. Status: run via the same wording as `runState` in `src/renderer/goal/RunLog.tsx` (move that function to `src/shared/runs.ts` so main and renderer share it); outside via its row (Working while last turn in progress, Waiting for you when needsYou, else Finished in <place>). `reply` per spec decision 2: outside Codex or terminal Claude: `continue` unless `continueBlock` says blocked; outside Claude desktop (startedIn 'claude'): `fork`; a run: `continue` (blocked while a takeover is refused for the same reasons).
3. `sessions.reply(ref, text)`: run ref: `continueRun`. Outside continue: file it with no goal, then `continueRun` (the existing takeover guard applies); a Codex "already has an active writer" error becomes "Open in the Codex app to reply: it has this thread open". Outside fork: start a loose Claude run with `forkFrom` = the session's native ref, the session's folder, its known model else the default; first event records `forkedFrom`. Returns the run ref.
4. `watch/unwatch`: one fs.watch per watched key on `recordPath` (re-resolve when it was null, for example a just-started run), debounced 150 ms, broadcasting `{ kind: 'thread', key }`; unwatch closes it; all close on window close. A run's status changes already broadcast `sessions`.
5. `setDone`, `file`, `folders` (spec 4.4), `chooseFolder` (Electron `dialog.showOpenDialog` with `openDirectory`, `createDirectory`). Preload exposes them all. IPC validates every argument like the existing handlers.
Done: `pnpm typecheck` clean (renderer may still be in progress), `pnpm vitest run tests/main` green.

### T4. Renderer (parallel with T1 to T3, against the contract and the fixture bridge)
Files: new `src/renderer/composer/SessionComposer.tsx` (+ module css), `FolderPicker.tsx`, `PermissionPicker.tsx`; new `src/renderer/thread/ThreadView.tsx` (+ css); `src/renderer/board/{SessionCard.tsx,Board.tsx,Board.module.css}`; `src/renderer/{App.tsx,App.module.css,views.ts}`; `src/renderer/state/useOrbit.ts`; `src/renderer/composer/Composer.module.css` (goal composer look); `src/renderer/fixtures/goals.fixture.ts` (fixture `sessions` bridge with a working Claude run with an open approval, a finished Codex run, outside sessions with threads); tests under `tests/renderer`.
1. Views: `{ kind: 'session'; ref }`, keys `session:<type>:<id>`; `viewFromKey` parses them.
2. `SessionComposer` per spec 4.5 and the Codex research (spec 3): surface with radius `var(--radius-xl)` or the nearest design token, raised background token, hairline border token, focus ring token; textarea grows 1 to 10 lines; utility row: ModelPicker, FolderPicker (recent + "Choose folder..."; remembers the last via the `composer.folder` setting), PermissionPicker (Auto, Full access; remembers via `composer.permission`); icon send button `ArrowUp` (aria-label "Send"), `Square` Stop while working (aria-label "Stop"); Enter sends, Shift+Enter newline, IME composition never sends; one send at a time; a rejection keeps the text and shows the error. Placeholder on the board "Ask Claude or Codex to do anything"; in a thread "Reply"; blocked shows the reason and disables send.
3. `ThreadView`: header (back "Board", title, HostBadge, folder, status), items (user right-aligned plain text block without fill, assistant prose, tools as a disclosure "Ran N tools" listing name and summary), "Earlier messages are not shown" when truncated, "Orbit cannot read this session's record" when null, PendingCard for each pending (reuse `src/renderer/goal/PendingCard.tsx`), out-arrow and resume command in the header. Watches on mount, unwatches on unmount, re-reads on `thread` and `sessions` events for its key. Sticks to the bottom while Chad is at the bottom. Marks a run's output seen while shown (`runs.markSeen`) and an outside session seen as `outside.open` does today only via the out-arrow.
4. `SessionCard`: band click calls `onView(row)`; separate `ArrowUpRight` icon button with HoverTooltip `Open in Claude` / `Open in Codex` when `row.opensIn`; a `kind: 'run'` card's Add to goal uses `sessions.file`, Mark done uses `sessions.setDone`. Board merges `outside` and loose run rows. Leave room in the card markup for the child-sessions expand toggle (a separate button; do not nest buttons).
5. App: composer pinned at the bottom of the Board and the thread view (sticky footer inside `.content`); not on For You or goal views. Sending from the Board starts a session and opens its thread view.
6. Goal composer (`Composer.tsx`) takes the same surface look; its behavior is unchanged.
Done: `pnpm vitest run tests/renderer` green; `tsc -p tsconfig.web.json` clean.

### T5. Integration, screenshots, gate (lead)
Full `pnpm typecheck`, `pnpm test`, fixture preview screenshots (board with composer, thread view with tools and approval, card with out-arrow), /simplify, /code-review, merge, build, smoke, restart Orbit.

## Review focus
1. A Claude desktop session replied to from Orbit never writes into the desktop session's own record (fork with a new id).
2. The migration on Chad's real database shape keeps every row (test with an old-shape database).
3. A loose run never appears in a goal's status, files or search hits, and goal views never crash on runs without goals.
