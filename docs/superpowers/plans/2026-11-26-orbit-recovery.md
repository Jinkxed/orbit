# Orbit Recovery and Search Implementation Plan (plan 4 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After Orbit closes or crashes mid-run, it reconciles each affected run from the provider's own record (recovering a turn that finished while Orbit was down, or naming the manual recovery step), marks a send it cannot confirm as "delivery uncertain" with a manual retry, and Chad can find any goal again by title, decision or filename.

**Architecture:** Each adapter gains `readHistory(nativeRef, folder)`: Claude reads the session transcript under `~/.claude/projects/*/<sessionId>.jsonl` (read only); Codex calls `thread/read` with `includeTurns`. A pure `reconcileRun(stored, history)` decides recovered / interrupted / delivery uncertain, and `RunSupervisor.reconcileAfterRestart` applies it after launch. Search is an SQLite FTS5 trigram index kept current by triggers over goals, decisions, artifacts and runs, queried through one IPC call and shown in a search popover.

**Tech Stack:** as plans 1 to 3. FTS5 with `tokenize='trigram'` verified available in Electron 45's `node:sqlite` (Node 24.22.3) on 2026-11-26.

**Spec:** `docs/superpowers/specs/2026-11-25-orbit-design.md` (build step 9, "Recovery", data model FTS5 line, status rules), `docs/brief.md` ("comparison and recovery", acceptance cases "Close the tab and find it again" and "Interrupt a run and restart the app"), the rulings files `2026-11-25-orbit-core-rulings.md`, `2026-11-25-orbit-context-rulings.md`, `2026-11-26-orbit-compare-rulings.md`.

**Scope:** build step 9. Out of scope: outside sessions (plan 5).

## Global Constraints

- Everything in plans 1 to 3's Global Constraints still binds.
- Orbit never writes to the official apps' stores; transcripts and Codex rollouts are read only, and Codex history is read through `thread/read` on Orbit's own app-server.
- Never auto-resend: an unconfirmed send is shown as "Delivery uncertain" with "Send again" and "Dismiss"; only Chad's click sends it again.
- A run is marked recovered only when the provider's record shows a completed turn whose user message matches Orbit's last stored user message (same text after whitespace normalization); otherwise it stays interrupted. A disconnected or unreadable record never reads as finished.
- Recovered assistant messages are stored as normal `message` events with `recovered: true` and shown with a "Recovered after restart" label.
- Search covers goal titles, confirmed and candidate decisions (not dismissed), artifact paths (file names match), and run titles; done goals and goals with closed tabs are included. Queries under 3 characters use `LIKE` instead of the trigram index.
- Reading transcripts is bounded: at most the last 2 MB of a Claude transcript; Codex `thread/read` with a 10 s timeout.

## Review Focus

1. **A dead run reads as finished.** Record missing, truncated, or showing an in-progress turn: the run stays interrupted with the manual step shown. Test in Task 2.
2. **Duplicate on restart.** Restart never sends anything by itself; "Send again" after a restart starts at most one send even on a double click. Test in Tasks 2 and 3.
3. **Recovered output from the wrong turn.** The record has an older completed turn but not the one Orbit sent: not recovered. Test in Task 2.
4. **Search misses a closed or done goal**, or a renamed file or decision edited after indexing. Test in Task 4.
5. **Search text from another source runs as markup.** Results render as text only. Test in Task 5.

---

### Task 1: Provider history readers

**Files:** Modify `src/main/providers/types.ts`, `src/main/providers/claude/adapter.ts` (or a new `claude/history.ts`), `src/main/providers/codex/adapter.ts`, `src/main/providers/fake.ts`; Test `tests/main/providers/history.test.ts` with recorded fixtures in `tests/fixtures/{claude,codex}/history-*`.

**Interfaces:**
- `interface ProviderHistory { turns: { userText: string; status: 'completed' | 'in_progress' | 'interrupted' | 'failed'; assistantFinal: string | null; endedAt: string | null }[] }` (oldest first); `ProviderAdapter.readHistory(nativeRef: string, folder: string): Promise<ProviderHistory | null>` (null when no record exists).
- Claude: locate `~/.claude/projects/*/<nativeRef>.jsonl` (glob, no cwd encoding guesses; `CLAUDE_PROJECTS_DIR` override for tests), read the last 2 MB, parse user and assistant entries into turns; a turn is completed when an assistant message with `stop_reason: end_turn` follows its user message. Probe the live format first and record it in `docs/feasibility.md` ("Recovery").
- Codex: `thread/read { threadId, includeTurns: true }` mapped from `Turn.status` (`inProgress` maps to in_progress) and the last agent message item.

- [ ] **Step 1: Probe** both formats read-only: Claude from existing transcripts already on disk under `~/.claude/projects` (the Claude CLI login on this machine is expired as of 2026-11-26, so no new Claude runs), Codex with a scratch-folder run on `gpt-6.1-terra`; save trimmed, scrubbed fixtures; archive Codex threads created.
- [ ] **Step 2: Failing tests:** `claude history parses completed and in-progress turns`; `claude history reads only the tail of a large transcript`; `claude history is null when no transcript exists`; `codex history maps turn statuses and final message`; `codex history is null for an unknown thread`.
- [ ] **Step 3: Implement.** **Step 4:** `pnpm test && pnpm typecheck`. **Step 5: Commit** `feat: read provider history for recovery`.

### Task 2: Reconcile after restart

**Files:** Create `src/main/recovery.ts`; Modify `src/main/supervisor.ts` (`reconcileAfterRestart` becomes async and runs before IPC as now), `src/shared/types.ts` (`NormalizedEvent` adds `{ type: 'delivery.uncertain'; text: string }` and `{ type: 'delivery.resolved' }`; `message` gains optional `recovered?: true`), `src/main/index.ts`; Test `tests/main/recovery.test.ts`, `tests/main/restart.test.ts`.

**Interfaces:** `reconcileRun(stored: { lastUserText: string | null; lastUserAt: string | null; hasLaterEvent: boolean }, history: ProviderHistory | null): { kind: 'recovered'; assistantFinal: string } | { kind: 'interrupted' } | { kind: 'delivery_uncertain'; text: string }` (pure). Rules: history null → interrupted, plus delivery_uncertain when the last stored event is the user message; the last history turn matching `lastUserText` and completed → recovered; a matching turn not completed → interrupted; no matching turn and the last stored event is that user message → delivery_uncertain; otherwise interrupted.

- [ ] **Step 1: Failing tests:** each rule above as its own test (including `older completed turn with different text is not recovered`); `restart recovers a turn that finished while closed: run idle with output, message stored with recovered flag, goal ready to review`; `restart with in-progress record leaves the run interrupted with the closed-while-active error`; `restart marks an unconfirmed send delivery uncertain and sends nothing`; `history read failure leaves the run interrupted`; `reconcile runs each provider read in parallel with a 10s cap`.
- [ ] **Step 2–4:** fail, implement, `pnpm test && pnpm typecheck`. **Step 5: Commit** `feat: reconcile runs from provider history after restart`.

### Task 3: Recovery UI

**Files:** Modify `src/renderer/goal/RunLog.tsx`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/main/supervisor.ts` (`resolveDelivery(runId, action: 'resend' | 'dismiss')`); Test `tests/renderer/RunLog.test.tsx` (or the existing run log test file), `tests/main/supervisor.test.ts`.

UI rules: an interrupted run shows "Interrupted when Orbit closed" (or its error) and the manual step: "Continue below to resume this session" plus the terminal command (`claude --resume <id>` or `codex resume <id>`) with a Copy button. A delivery-uncertain message shows the text, "Orbit cannot confirm this was delivered", and "Send again" / "Dismiss"; both record `delivery.resolved`; "Send again" calls `continueRun` once (button locks). Recovered messages show "Recovered after restart".

- [ ] **Step 1: Failing tests:** `interrupted run shows the resume command for its provider`; `send again continues once and resolves`; `dismiss resolves without sending`; `resolved delivery shows no actions`; `resolveDelivery twice sends once`. **Step 2–4.** Screenshot the run log states in the built app. **Step 5: Commit** `feat: recovery actions in the run log`.

### Task 4: Search index

**Files:** Modify `src/main/store/schema.sql`; Create `src/main/store/search.ts`; Modify `src/main/ipc.ts`, `src/preload/index.ts`, `src/shared/types.ts`; Test `tests/main/store/search.test.ts`.

**Interfaces:** `search_index` FTS5 table `(goal_id UNINDEXED, kind UNINDEXED, ref_id UNINDEXED, text, tokenize='trigram')`; triggers on insert/update/delete of goals (title), decisions (text; removed when dismissed), artifacts (path), runs (title, generated_title); `rebuildSearchIndex(db)` at launch when the table is empty. `search(db, query, limit = 50): SearchHit[]` with `SearchHit { goalId; goalTitle; kind: 'goal' | 'decision' | 'file' | 'run'; refId; text; done: boolean }`, best match first, at most 10 per goal. Bridge `search(query: string): Promise<SearchHit[]>` (query trimmed, max 200 chars).

- [ ] **Step 1: Failing tests:** `finds a goal by title`; `finds a closed-tab goal by a file name`; `finds a done goal by a decision`; `dismissed decisions are not found`; `edited decision text is found by its new text only`; `two-character query falls back to LIKE`; `query with FTS syntax characters does not throw`; `rebuild indexes existing rows`. **Step 2–4. Step 5: Commit** `feat: search index over goals, decisions, files and runs`.

### Task 5: Search UI

**Files:** Create `src/renderer/search/Search.tsx` (+ css); Modify `src/renderer/App.tsx`, `src/renderer/tabs/GoalTabs.tsx` (search button in both layouts), `src/renderer/state/useOrbit.ts`; Test `tests/renderer/Search.test.tsx`.

UI rules: Cmd+K or the search button opens a popover with an input; results grouped by goal (goal icon, color, title, "Done" tag when done), each hit labeled File, Decision, Run or Goal with the matched text; arrow keys and Enter select; selecting opens the goal (reopening its tab) and scrolls to and briefly highlights the decision or file. Results are plain text. Debounce 150 ms.

- [ ] **Step 1: Failing tests:** `cmd+k opens search and focuses the input`; `selecting a file hit opens its closed goal`; `results render markup as text`; `escape closes`. **Step 2–4**, screenshot in the built app. **Step 5: Commit** `feat: search`.

### Task 6: Acceptance for plan 4

- [ ] **Step 1:** Extend `scripts/acceptance.ts` with step 12 (start a Claude run on a long instruction, kill the app mid-turn, relaunch: the run is recovered or shows the manual step; no duplicate run; screenshot), step 13 (kill the app between the stored user message and the send; relaunch: "Delivery uncertain" shown, nothing resent; "Send again" sends once), step 14 (close a goal's tab, find it by a file name and by a decision; mark done; still found; screenshot).
- [ ] **Step 2:** `pnpm build && ORBIT_ACCEPT_SOURCE=codex pnpm acceptance 12 13 14` (Codex source while the Claude login is expired; the driver's Claude path stays the default); record in `docs/superpowers/plans/2026-11-26-orbit-recovery-acceptance.md`. **Step 3: Commit** `test: plan 4 acceptance`.
