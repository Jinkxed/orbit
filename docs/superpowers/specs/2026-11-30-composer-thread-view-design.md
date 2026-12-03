# Orbit: composer and in-Orbit thread view

Date: 2026-11-30. Owner: Chad. Status: approved (Chad, 2026-11-30: "Yes, all five").

## 1. Intent

Chad's words: "at the bottom of orbit, i should have an input line identical to the chatgpt codex input box so I can basically start and monitor sessions directly from that interface, this should probably also include our own view of the thread of messages or session reading. So right now we deeplink to the desktop, but that should just be like an out arrow icon, native clicking on the card should open our own view of the session inside orbit."

It succeeds when Chad types a task into the box at the bottom of the Board, picks model, folder and permissions, presses Enter, sees a new card land in Working, clicks it, watches the thread update live, answers an approval there, and replies from the same box; and when clicking any outside session's card shows its thread inside Orbit, with the old deep link one out-arrow away.

## 2. Decisions (Chad, 2026-11-30, all as recommended)

1. **Sessions started from the composer belong to no goal.** `runs.goal_id` and `steps.goal_id` become nullable (table rebuild migration). Goal-less runs ("loose runs") show on the Board as session cards. "Add to goal" moves the run (and its step) into a goal.
2. **Replying to an outside session.** Codex: continue in place (the app-server's writer lock refuses a thread another process holds; Orbit then says "Open in the Codex app to reply"). Claude started in a terminal: continue in place behind the existing quiet guard (`continueBlock`). Claude desktop session: reply as a fork (`claude --resume <orig> --fork-session --session-id <new>`), owned by Orbit, so a turn can never be orphaned; the desktop session is untouched and keeps its own card.
3. **Permissions.** Same defaults as goal runs (`auto`: Claude auto mode, Codex on-request with auto review). The composer has a permission picker: Auto or Full access. Approvals for runs Orbit drives are answered in the thread view with the existing PendingCard. An outside session Orbit only observes is approved in its own app (out-arrow).
4. **Thread view content.** User and agent text in full; tool calls between texts fold into one line ("Ran 6 tools") that expands to one line per tool (name and target, no output); a status line on top (Working, Waiting for you, Finished, Failed); approvals inline for driven runs; live updates.
5. **Composer scope.** Pinned at the bottom of the Board (starts a session) and the thread view (replies). Controls: model (with effort), folder (recent folders, goal home folders, "Choose folder..."), permissions. Enter sends, Shift+Enter is a newline. The goal view keeps its behavior (Cmd+Enter) but takes the same look. For You unchanged. Attachments deferred.

## 3. Research this is based on

- Codex app (now inside ChatGPT.app): bundle strings and CSS read read-only, plus learn.chatgpt.com docs (permission-modes, worktrees, settings, commands). Rounded raised surface (radius about 22 to 28px, elevation shadow), grows with the text to a max height, placeholder "Ask Codex to do anything"; a utility row under the text with model and effort, permissions (Ask for approval / Approve for me / Full access), Local or Worktree, branch; Send becomes Stop while a turn runs; Enter sends. In an existing thread the location is fixed, model and permissions stay editable. No screenshots were taken.
- Collision probes (throwaway sessions, cleaned up; notes in the shared notes folder): a second `claude --resume` beside a held session succeeds silently and the holder's next turn orphans it (transcript fork); a second Codex app-server's `thread/resume` is refused with "thread ... already has an active writer". `--fork-session --session-id <uuid>` carries the history into the chosen id.

## 4. Design

### 4.1 Data

- Migration in `migrate()`: when `runs.goal_id` or `steps.goal_id` is NOT NULL, rebuild the table with the column nullable (foreign keys off, copy, drop, rename, recreate indexes, `foreign_key_check`), once. Add `runs.done_at INTEGER` (Chad marked a loose run done).
- `Run.goalId: string | null`. Every goal-scoped path ignores loose runs (they never feed a goal's status, files, decisions, comparisons, handoffs, search goal hits). Housekeeping titles and update lines, recovery after restart, and For You follow-ups still cover them.
- Board rows: `OutsideRow` gains `kind: 'outside' | 'run'`. A loose run maps to a row: `id` = run id, title = generated title or instruction, `lastTurn` = `in_progress` while active else from status, `needsYou` = an open pending request, `seenAt` = output seen, `markedDoneAt` = `done_at`, `opensIn` null for Orbit-started runs (Codex runs open in the Codex app, which lists Orbit threads), `resumeCommand` from `resumeCommand(run)`. `sessionPlacement` places both kinds unchanged.
- An outside session replied to in place becomes a loose run through the filing path with no goal (`external_sessions.state = 'filed'`, run origin `external`), so its card continues as a run card. A Claude desktop fork is a new loose run (origin `orbit`, `forkedFrom` recorded on its first event); the outside session stays.

### 4.2 Thread reading

- `SessionSource.readThread(nativeRef): Promise<Thread | null>` and `recordPath(nativeRef): Promise<string | null>` per provider, read only, parsing the tail (2 MB, flag `truncated`). Claude: transcript lines of type user (string or text content, not tool results, not meta, not sidechain) and assistant (text blocks; tool_use blocks as tool calls). Codex: rollout `response_item` messages and function or custom tool calls.
- `Thread = { items: ThreadItem[]; truncated: boolean }`, `ThreadItem = user | assistant | tools` (consecutive tool calls grouped; summary from `firstTargetString`).
- One reader serves both kinds of card: a loose run reads its own native record (Orbit's runs write the same transcripts), so the view never splits history between "before Orbit" and "Orbit events".

### 4.3 Live updates

`sessions.watch(ref)` makes main watch that one record file (fs.watch, debounced 150 ms) and broadcast `{ kind: 'thread', key }`; `unwatch` stops it. Loose run state changes broadcast `{ kind: 'sessions' }`. The renderer re-reads the thread on each.

### 4.4 Starting and replying

- `sessions.start({ provider, model, effort, folder, permissionProfile, text })`: supervisor `startRun` with no goal, the given folder (must exist) and profile. Returns the run.
- `sessions.reply(ref, text)`: a loose run continues (`continueRun`); an outside session follows decision 2 and resolves to the run ref the view switches to. Refusals come back as errors the composer shows.
- `sessions.thread(ref)`: `{ ref, provider, title, folder, status, thread, run, pending, opensIn, resumeCommand, reply }` where `reply` is `{ mode: 'continue' | 'fork' | 'blocked', message }`.
- `sessions.folders()`: distinct recent folders (loose runs, goal runs, outside sessions, goal homes), newest first, at most 12; `sessions.chooseFolder()`: native folder dialog.

### 4.5 UI

- `SessionComposer` (new, `src/renderer/composer/`): rounded surface on the design-system raised background token with a hairline border, auto-growing textarea (1 to 10 lines), a utility row: model picker (existing ModelPicker), folder picker, permission picker; a round icon send button (ArrowUp) that becomes Stop (Square) while the run works. Enter sends, Shift+Enter newline. On the Board it starts; in the thread view it replies, with the folder fixed and the model fixed to the run's.
- `ThreadView` (new, `src/renderer/thread/`): header with back to Board, title, provider mark, folder, status line, out-arrow; the items; PendingCard for open approvals; composer pinned at the bottom; scrolls to the bottom on open and stays pinned while at the bottom.
- `SessionCard`: the card body (title band) opens the thread view; a separate out-arrow icon button (lucide `ArrowUpRight`, HoverTooltip "Open in Claude" or "Open in Codex") opens the app link when the row has one. Kept separate from the child-sessions expand toggle.
- View: `{ kind: 'session'; ref: SessionRef }`; not a tab, not persisted beyond the selected key (`session:<outside|run>:<id>`).
- The goal composer takes the same surface look.

## 5. Out of scope

Attachments, slash commands, @ mentions, worktree or branch pickers, steer-vs-queue settings, cloud runs, editing a fork back into the desktop session.
