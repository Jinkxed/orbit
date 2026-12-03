# Session Rename Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Rename any session in Orbit and have the name reach the provider app (Claude desktop, Codex app); a rename made in either app shows up in Orbit. Add an `orbit://session/<provider>/<nativeRef>` link that opens a session in Orbit.

**Architecture:** One `session_titles` row per renamed or app-titled session, keyed by `(provider, native_ref)`, is the name Orbit shows ahead of every older rule. Orbit-side renames write the row and push: Codex through the shared app-server's `thread/name/set`; Claude desktop by posting one inbox message into the session's live process asking it to call the desktop's own `mcp__ccd_session_mgmt__set_session_title`, which Orbit's PermissionRequest server answers `allow` automatically for that exact request. App-side renames are read from the Claude desktop metadata files (already watched and read every scan) and from Codex's append-only `~/.codex/session_index.jsonl`.

**Tech Stack:** TypeScript, Electron 45, node:sqlite, React with `@section/design-system`, vitest.

## Decisions (Chad, 2026-12-01)

- Two-way sync for both providers.
- Orbit to Claude desktop goes through the session itself (inbox message, then `set_session_title`). Orbit auto-allows that one tool call when tool, session and title match exactly what Orbit sent; every other approval is unchanged.
- A Claude desktop session that is not running: Orbit shows the new name at once, marks it "syncs when the session is next open in Claude", and sends the rename the next time that session's process starts. Only the renamed session ever gets the extra turn.
- Rename from the thread view title (click to edit in place, Enter saves, Esc cancels) and from a Rename item on the board card's menu.
- Orbit-started Claude runs do not exist in Claude desktop (no metadata file, no desktop id): their rename is Orbit-only and says so. Terminal Claude sessions likewise.

## Probe evidence (2026-12-01)

- Codex `thread/name/set` persists to `session_index.jsonl` and `state_5.sqlite threads.name`; a fresh app-server reads it back. A rename does not change `updatedAt`, so the existing cursor scan never sees it. Nothing listens on `~/.codex/ipc/ipc.sock`; the running Codex app talks to its own app-server over stdio, so an Orbit-side rename cannot appear live in the open Codex window (it shows on the app's next load of the thread list: Chad confirmed after relaunching ChatGPT that the Orbit-side name "Enterprise proposal details - from Orbit" showed).
- Claude desktop keeps titles in memory: an external write to `local_<id>.json` was ignored and overwritten on its next save (`previousTitles` held the pre-write title). Its own renames write `title`, `titleSource: "user"` and `previousTitles` to that file.
- A desktop session handed an inbox message called `set_session_title` with `{"session_id":"self","title":...}`; the call raised a PermissionRequest that Orbit's forwarder caught (the current title was user-set, so the app asks; app-generated titles are replaced without asking).
- The `ccd_*` MCP servers are SDK servers inside the desktop app, reachable only through the desktop-launched CLI's own stdio; Orbit cannot call them directly.

## Global Constraints

- Read only on every provider store: never write under `~/.claude`, `~/.codex`, or `~/Library/Application Support/Claude`. Writes go only through the CLIs (app-server call, inbox message).
- Tests never touch `~/Documents/orbit`, `~/.claude`, `~/.codex` or the desktop folder: temp `ORBIT_HOME`, `CLAUDE_DESKTOP_SESSIONS_DIR`, `CODEX_HOME`.
- No silent fallbacks: a push that fails or is not confirmed shows on the session as a sync line with the reason.
- No em dashes anywhere. Design-system components and tokens only; no grey fills, no extra containers.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. The branch merges locally with `git merge --no-ff` after the merge gate (/simplify then /code-review on the final diff). The repo has no remote.

## Data model

```sql
CREATE TABLE IF NOT EXISTS session_titles (
  provider   TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  title      TEXT NOT NULL,   -- the name Orbit shows
  app_title  TEXT,            -- the last title read from the provider app (null: none seen yet)
  sync       TEXT,            -- null (in sync or Orbit-only), 'queued', 'sending', 'failed'
  sync_error TEXT,            -- why the last push failed, shown on the session
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref)
);
```

Rules:
- **Orbit rename** `(ref, title)`: trim, 1 to 200 characters. Set `title`, `updated_at`; then push (below). Same title as current: no-op.
- **App title seen** `(ref, appTitle)`: when no row exists, insert one only if Orbit lists the session (an external row or a run has that ref) and set `title = app_title = appTitle`. When a row exists and `appTitle !== app_title`: set `app_title = appTitle`; if `sync` is null set `title = appTitle` too (the app renamed it). If `sync` is 'queued' or 'sending' and `appTitle === title`, that is the push landing: clear `sync`. If `sync` is 'queued'/'sending' and the app shows something else, the app's newer rename wins: `title = appTitle`, `sync = null`, drop the pending push.
- **Display precedence:** `session_titles.title`, then every existing rule unchanged (`OutsideRow.title`, `generatedTitle ?? instruction`, `outsideTitle`). Applies to board outside rows, goal-less run rows, goal run log rows, thread header, family tabs, todo source titles.

## Tasks

Task 1 lands first; Tasks 2 to 5 then run in parallel in this worktree (each owns the files listed; `src/main/index.ts` wiring goes in a block of its own per task).

### Task 1: store, display precedence, rename IPC

**Files:** `src/main/store/schema.sql`, `src/main/store/sessionTitles.ts` (new), `src/main/outside/file.ts` (`outsideRows`, `looseRunRows`), `src/main/sessions.ts` (thread `title`, family tab titles), `src/main/store/runs.ts` (goal run rows title), `src/main/store/todos.ts` (`source_title`), `src/shared/types.ts`, `src/shared/thread.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/renderer/fixtures/goals.fixture.ts`, tests.

- [ ] `sessionTitles.ts`: `renameInOrbit(db, provider, ref, title)`, `observeAppTitle(db, provider, ref, appTitle, listed: boolean): 'changed' | 'landed' | 'none'`, `setSync(db, provider, ref, sync, error?)`, `titleOf(db, provider, ref)`, `titlesFor(db, refs)`, `queued(db, provider)`. Pure SQL plus the rules above; unit tests for every rule (including the app-wins-over-queued case and the landing case).
- [ ] Shared: `SessionSync = { state: 'queued' | 'sending' | 'failed'; error: string | null } | null` on `OutsideRow`, the loose run row, `Run` (display fields) and `SessionThread`; `SessionThread.renamable: boolean`. Orbit-only is derived, not stored: a Claude session with no desktop id.
- [ ] Display precedence wired at each listed site (one join or one `titlesFor` lookup per list, no N+1).
- [ ] IPC `orbit:sessions:rename(ref: SessionRef, title: string)`: resolves provider and native ref from the outside row or run, validates, calls `renameInOrbit`, then calls an injected `push(provider, ref): Promise<{orbitOnly: boolean}>` (Task 3 supplies it; until then it returns `{orbitOnly: false}`) and returns `{orbitOnly}` to the renderer, broadcasts `outside`, `sessions`, `goals` for its goal and `thread` for its keys. Preload `sessions.rename`. IPC test asserts the stored title and the broadcasts.

### Task 2: app to Orbit

**Files:** `src/main/outside/watcher.ts`, `src/main/outside/sources/claude.ts`, `src/main/outside/sources/codex.ts`, `src/main/outside/sources/types.ts`, `src/main/outside/codexIndex.ts` (new), `src/main/index.ts` (own block), tests.

- [ ] Claude: `appState()` already reads every desktop file each scan and carries `title`. In `runScan`, for every app state whose ref Orbit lists (external row or run), call `observeAppTitle`. Filed sessions included (today their title is never refreshed). A desktop rename alone (no transcript write) must reach Orbit: test with a fixture desktop file renamed between two scans and no transcript change.
- [ ] Codex: `codexIndex.ts` reads `session_index.jsonl` from a stored byte offset (setting `codex.index.offset`; a file shorter than the offset restarts at 0), takes the last `thread_name` per `id`, and calls `observeAppTitle` for listed refs. The Codex source's `folders()` adds `$CODEX_HOME` non-recursively for that file (or a dedicated `fs.watch` on the file, debounced like the watcher). First run reads the whole file (94 KB today).
- [ ] Any `changed` or `landed` result broadcasts like a listing change.

### Task 3: Orbit to app

**Files:** `src/main/rename/push.ts` (new), `src/main/approvals/server.ts`, `src/main/providers/codex/adapter.ts`, `src/main/outside/liveness.ts` (started hook only if missing), `src/main/index.ts` (own block), tests.

- [ ] Codex: `CodexAdapter.setThreadName(threadId, name)` over `call('thread/name/set', {threadId, name})`. Push sets `sync='sending'`, then on success `app_title = title`, `sync = null`; on error `sync='failed'` with the message.
- [ ] Claude, session has a desktop id: find its live holder (`liveness.refresh`, `inboxRefusal`). Holder present: register an expected approval `{sessionId, title, expires: now + 120 s}`, post `inboxLine(sessionId, text)` with text exactly:
  `Orbit rename request: call mcp__ccd_session_mgmt__set_session_title with session_id "self" and title ${JSON.stringify(title)}. Do nothing else, and reply with only: Renamed.`
  and set `sync='sending'`. Confirmation is Task 2's `landed` result; no landing within 120 s sets `sync='failed'` with "Claude did not confirm the rename". Holder absent: `sync='queued'`.
- [ ] Claude, no desktop id (Orbit run, terminal session): no push; return `{orbitOnly: true}`.
- [ ] Queue drain: when liveness reports a Claude session started, push each queued rename for that ref (one at a time per session). Orbit start drains queued renames for sessions already running.
- [ ] Auto-allow seam in `ApprovalServer.received`, after the pass-through/driven/holdsCodex gate and before `describeRequest`: new dep `autoAllow(request): boolean`. True only when provider is claude, tool is `mcp__ccd_session_mgmt__set_session_title`, `request.sessionId` has an unexpired expectation, `input.title === expected.title`, and `input.session_id` is `"self"`, the CLI session id, or its desktop id. A match consumes the expectation and answers `decisionOutput(request, 'allow')` with no box and no `onChange`. Tests: exact match allows once; second identical request shows the box; different title, different session, different tool, expired expectation each show the box.
- [ ] A Codex push or a Claude post that throws never leaves `sync='sending'` behind.

### Task 4: rename UI

**Files:** `src/renderer/thread/ThreadView.tsx` (+ css module), `src/renderer/board/SessionCard.tsx` (+ css), `src/renderer/MenuList.tsx` if an item type is needed, `src/renderer/state/useOrbit.ts`, tests.

- [ ] Thread header: when `renamable`, clicking the title turns it into a text input with the same type style (heading-h3), selected text, Enter or blur saves (empty or unchanged cancels), Esc cancels. Saving calls `bridge.sessions.rename`; an error shows with the existing `useAction` error pattern.
- [ ] Under the title, one muted line only when needed: queued "Syncs to Claude when the session is next open", sending "Renaming in Claude…" / "Renaming in Codex…", failed "Not renamed in Claude: <reason>", orbit-only (from the rename call's result, shown only right after that rename) "Renamed in Orbit only: this session is not in Claude desktop".
- [ ] Session card: add "Rename" to the card's existing menu (`MenuList`, SessionCard l.248), which opens the same inline edit on the card title.
- [ ] Renderer tests: edit, save, Esc, empty cancels, sync line text per state.

### Task 5: orbit:// deep link

**Files:** `src/main/deepLink.ts` (new), `src/main/index.ts` (own block), `src/preload/index.ts`, `src/renderer/state/useOrbit.ts`, tests.

- [ ] `parseOrbitUrl(url)`: `orbit://session/<claude|codex>/<nativeRef>` (ref validated like `parseForwarded` session ids) to `{provider, ref}`, else null.
- [ ] Main: `app.setAsDefaultProtocolClient('orbit')` (in dev with `process.execPath` and the app path argument so the dev Electron bundle registers); `app.on('open-url')` (macOS) resolves `{provider, ref}` to a `SessionRef` (an external row, else the newest run with that ref) and sends `orbit:navigate` with the view key to the focused window, creating and focusing a window when none exists; a URL arriving before the window loads is held and sent after `did-finish-load`. No single-instance lock (Chad runs several worktree builds at once).
- [ ] Preload `onNavigate(cb)`; `useOrbit` calls `select({kind:'session', ref})`.
- [ ] Tests: URL parsing (valid, wrong provider, bad ref, extra path), ref resolution (outside row, run, unknown ref is ignored and logged).
- [ ] Verify by hand: `open 'orbit://session/claude/<ref>'` with Orbit running from this worktree switches the window to that session; screenshot.

## Review focus

1. A rename in Claude desktop with no transcript write reaches Orbit's card and thread title within one scan (Task 2 test).
2. Orbit's auto-allow cannot approve anything but the exact rename it sent, once (Task 3 tests).
3. A queued Claude rename is sent when the session starts, and a newer app-side rename cancels it (Task 1 and 3 tests).
4. Nothing writes under a provider store (grep in review; the only writes are app-server calls and inbox posts).

## Acceptance (live, with Chad)

- Rename a running Claude desktop session from Orbit: Claude shows the new title with no prompt. Link him straight to it with `orbit://session/claude/<ref>`.
- Rename a Codex thread from Orbit: Codex shows it after relaunch (or live if the app refreshes).
- Rename each in its app: Orbit's card and thread title follow within seconds.
- Rename a Claude desktop session that is not running: Orbit shows "Syncs to Claude when the session is next open"; opening it in Claude applies it.
