# Orbit Outside Sessions Implementation Plan (plan 5 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Orbit notices Claude Code and Codex sessions started outside it (terminal, Claude desktop, the Codex app), suggests which goal each belongs to, and files one under a goal only when Chad confirms; a filed session shows in the goal with its status, and Chad can continue it from Orbit once it is idle.

**Architecture:** A `SessionWatcher` in main lists outside sessions every 60 s and on window focus: Claude transcripts under `~/.claude/projects/*/*.jsonl` (plus Claude desktop metadata `~/Library/Application Support/Claude/claude-code-sessions/**/local_*.json` for titles when present), and Codex threads via `thread/list` on Orbit's app-server. Sessions Orbit launched (native refs in `runs`), ephemeral housekeeping threads and Orbit's scratch folders are excluded. Each new session gets a suggestion: folder match first, then a housekeeping `suggest_goal` call on its first message when housekeeping is on. Rows live in `external_sessions`. Filing creates a run with `origin = 'external'`, observed through `readHistory(nativeRef)` (plan 4; returns turns, `lastActivityAt`, `precision`) on each scan; Orbit drives it only after Chad continues it while idle.

**Tech Stack:** as plans 1 to 4.

**Rulings:** core, context, compare and recovery rulings files in docs/superpowers/plans.

**Spec:** `docs/superpowers/specs/2026-11-25-orbit-design.md` ("Outside sessions", section 6 decisions on outside sessions and housekeeping goal suggestions, 10a "Outside-session history", data model `external_sessions`), `docs/brief.md` decisions log (no silent auto-filing).

**Scope:** build step 10.

## Global Constraints

- Everything in plans 1 to 4's Global Constraints still binds.
- Never auto-file: a session reaches a goal only through Chad's click on "File under ...". A dismissed session never comes back.
- Read only: Orbit never writes to `~/.claude/**`, `~/Library/Application Support/Claude/**` or `~/.codex/**`.
- First scan covers sessions active in the last 30 days; later scans only sessions with activity since the previous scan (mtime or `updatedAt` cursor stored in settings `outside.cursor.claude` / `outside.cursor.codex`).
- Reading per session is bounded: first user message from the first 256 KB, status from the last 2 MB (Claude); `thread/list` pages of 50 (Codex).
- Excluded: native refs of any Orbit run; Codex `ephemeral` threads; folders under `os.tmpdir()` with Orbit's housekeeping scratch prefix and under `<orbitHome>/comparisons`; Claude sessions with fewer than one user message.
- Suggestions are labeled generated when they come from housekeeping; a folder match is labeled "Same folder as <goal>".
- An outside run's approvals stay in the official app: Orbit shows "Approvals for this session are in <Claude / the Codex app>" and never answers them.
- Continue on an external run is enabled only when its record shows the last turn completed and no record write in the last 2 minutes; otherwise the composer explains why.

## Review Focus

1. **Silent filing.** No code path files a session without the explicit action. Test in Task 3.
2. **Orbit's own sessions suggested back.** Runs Orbit launched, comparison runs, and housekeeping threads must never appear as outside sessions. Test in Task 2.
3. **Driving a busy outside session.** Continue while the official app or terminal is mid-turn would interleave two writers. Test in Task 4.
4. **Huge history on first launch.** Hundreds of transcripts must not block the UI or main thread; scans are async and bounded. Test in Task 2.
5. **Wrong goal suggestion presented as fact.** A housekeeping suggestion always shows its Generated label; Chad can pick any other goal. Test in Task 3.

---

### Task 1: External sessions store and listing

**Files:** Modify `src/main/store/schema.sql` (`external_sessions(id PK, provider, native_ref, folder, title, first_message, last_activity_at, suggested_goal_id, suggestion_source CHECK IN ('folder','generated') , state CHECK IN ('new','filed','dismissed'), run_id, created_at, UNIQUE(provider, native_ref))`); Create `src/main/store/external.ts`, `src/main/outside/list.ts` (`listClaudeSessions(since)`, `listCodexSessions(since)` returning `{ provider, nativeRef, folder, title, firstMessage, lastActivityAt }[]`); Test `tests/main/outside/list.test.ts` with fixture dirs (`CLAUDE_PROJECTS_DIR`, `CLAUDE_DESKTOP_SESSIONS_DIR` overrides) and a fake Codex client.

- [ ] **Step 1:** Live probe the desktop metadata fields and `thread/list` fields (`cwd`, `preview`, `updatedAt`, `ephemeral`, source kinds) read-only; record in `docs/feasibility.md` ("Outside sessions"). **Step 2: Failing tests:** `lists claude transcripts since a cursor with folder and first message`; `uses desktop metadata title when present`; `lists codex threads since a cursor`; `skips ephemeral threads and sessions without a user message`; `reads at most the first 256 KB for the first message`. **Step 3–4.** **Step 5: Commit** `feat: list outside Claude and Codex sessions`.

### Task 2: Watcher, exclusions and suggestions

**Files:** Create `src/main/outside/watcher.ts`, `src/main/outside/suggest.ts`; Modify `src/main/housekeeping/prompts.ts` (task `suggest_goal`: input = goal titles with ids + session first message and folder; output `{ goalId: string | null }`, validated against the given ids), `src/main/index.ts` (start after reconcile; scan on focus); Test `tests/main/outside/watcher.test.ts`.

**Interfaces:** `SessionWatcher.scan(): Promise<number>` (new rows), single-flight (overlapping scans fold into one); `suggestGoal(db, session, housekeeper | null): Promise<{ goalId; source: 'folder' | 'generated' } | null>` (folder equal to or inside a goal's home folder or a folder of the goal's recent runs, most recent run wins; else housekeeping; else null).

- [ ] **Step 1: Failing tests:** `orbit runs are never listed`; `comparison and housekeeping folders are excluded`; `first scan covers 30 days, later scans only since the cursor`; `overlapping scans run once`; `folder match beats housekeeping`; `housekeeping suggestion of an unknown id is dropped`; `housekeeping off leaves no suggestion`; `scan of 500 fixture transcripts finishes without blocking (yields between files)`. **Step 2–4. Step 5: Commit** `feat: watch for outside sessions and suggest goals`.

### Task 3: Filing UI

**Files:** Create `src/renderer/outside/OutsideSessions.tsx` (+ css); Modify `src/renderer/board/Board.tsx` (an "Outside sessions" list above the columns when any are new), `src/main/ipc.ts`, `src/preload/index.ts`, `src/shared/types.ts` (bridge `outside.list()`, `outside.file(id, goalId)`, `outside.dismiss(id)`, `outside.scan()`); Test `tests/renderer/OutsideSessions.test.tsx`, `tests/main/outside/file.test.ts`.

UI rules: each row shows provider, title or first message (one line), folder, last activity, and the suggestion ("Same folder as <goal>" or the goal with a Generated tag); "File under <goal>" files to the suggestion, a goal picker files elsewhere, "Dismiss" hides it for good. No row without suggestion files anywhere until Chad picks a goal. `file` creates a step (action `external`) and a run with `origin 'external'`, the session's native ref and folder, status from `readHistory` (idle with output when the last turn completed, running when in progress), and imports the last completed turn's user and assistant messages as events; filing twice is a no-op.

- [ ] **Step 1: Failing tests:** `nothing is filed without the file action`; `file uses the chosen goal`; `filing twice creates one run`; `dismissed sessions stay hidden after a rescan`; `generated suggestion shows its label`. **Step 2–4**, screenshot. **Step 5: Commit** `feat: file outside sessions under goals`.

### Task 4: Observing and continuing filed sessions

**Files:** Modify `src/main/outside/watcher.ts` (each scan refreshes filed external runs from `readHistory`: new completed turns imported as events, status updated, `last_event_at` from the record), `src/renderer/goal/RunLog.tsx` (external label "Started in <Claude / Codex app / terminal>", approvals note, resume command), `src/renderer/goal/GoalView.tsx` / `Composer.tsx` (continue gating), `src/main/supervisor.ts` (`continueRun` on an external run checks the idle rule and then switches the run to Orbit-driven via resume); Test `tests/main/outside/observe.test.ts`, composer test.

- [ ] **Step 1: Failing tests:** `a new completed turn in the record appears in the goal`; `an in-progress record shows working and goes stale to last seen working`; `continue is refused while the record shows a turn in progress or a write in the last 2 minutes`; `continue on an idle external run resumes the same session once`; `external run never shows answer buttons for its approvals`. **Step 2–4**, screenshot. **Step 5: Commit** `feat: observe and continue filed outside sessions`.

### Task 5: Acceptance for plan 5

- [ ] **Step 1:** Extend `scripts/acceptance.ts` with step 15 (the Claude CLI login is expired on this machine as of 2026-11-26, so the app runs with `CLAUDE_PROJECTS_DIR` pointing at a temp folder holding a scrubbed transcript whose cwd is a goal's home folder, plus a real Codex thread made outside Orbit in another goal's home folder; Orbit lists both with "Same folder as <goal>"; nothing filed until the click; file the Codex one; the run appears with its answer; screenshot) and step 16 (a Codex thread made outside Orbit via its own app-server with `clientInfo.name = "acceptance"` in a scratch folder; listed; dismiss; rescan; stays hidden; archive the thread).
- [ ] **Step 2:** `pnpm build && pnpm acceptance 15 16`; record in `docs/superpowers/plans/2026-11-26-orbit-outside-acceptance.md`. **Step 3: Commit** `test: plan 5 acceptance`.
