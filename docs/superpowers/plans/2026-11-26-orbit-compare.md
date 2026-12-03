# Orbit Compare Implementation Plan (plan 3 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From any finished answer or file in a goal, Chad can get a second opinion (the first answer withheld) or a review (the exact answer or file version sent), preview exactly what goes out, see both results side by side in the goal, and adopt selected review findings as a new step.

**Architecture:** A comparison is a new step with action `second_opinion`, `review` or `adopt`, linked to the run it is about through a `comparisons` row. Pure packet builders in `src/main/context/compare.ts` read one goal's rows and produce an opinion packet (question, constraints, source materials; never the answer or anything derived from it) or a review packet (the answer text or a content-addressed snapshot of the file version, the requirements, Chad's instructions). Comparison runs execute in a fresh folder under the data root, so a second opinion cannot read the first answer's files on disk. The renderer previews the packet (as with handoffs), and a Comparisons section shows original and result side by side.

**Tech Stack:** as plans 1 and 2 (Electron 45, TypeScript strict, `node:sqlite`, React, vitest, `@section/design-system`, Playwright Electron for acceptance).

**Spec:** `docs/superpowers/specs/2026-11-25-orbit-design.md` (build step 8, "Context builder", "Artifacts and versions"), `docs/brief.md` ("Get a second opinion", "Review this work", acceptance case "Request both a second opinion and a review"), and the rulings files `docs/superpowers/plans/2026-11-25-orbit-core-rulings.md`, `2026-11-25-orbit-context-rulings.md`.

**Scope:** build step 8. Out of scope: restart recovery, delivery uncertain and search (plan 4); outside sessions (plan 5).

## Global Constraints

- Everything in plans 1 and 2's Global Constraints still binds (binaries, ORBIT_HOME in tests, never touch `~/Documents/orbit` from tests, default models and permission profiles, no em dashes, design-system tokens only, white backgrounds, no gratuitous containers or fills, commit trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`).
- A second opinion packet never contains: the answered run's assistant messages, its generated title or update line, decisions whose `source_run_id` is the answered run, artifact versions whose `run_id` is the answered run, or anything from another goal.
- A review packet carries the exact target: the answer text as stored, or a file version identified by SHA-256 whose snapshot bytes hash to that value; a mismatch rejects the start.
- Snapshots live at `<orbitHome>/snapshots/<sha256>/<basename>`, written once, mode 0444, never overwritten.
- Comparison runs run in `<orbitHome>/comparisons/<runId>/` (created at start). Second opinion source materials are copied into `sources/`; a review's file snapshot is copied into `reviewed/`. Exception (ruling, so code questions keep their repo): a second opinion on a run that recorded no artifact versions runs in that run's folder, since nothing it wrote is on disk to leak; the preview says which folder it will use.
- Default provider for both actions: the other provider than the answered run, at that provider's default model and effort; Chad can change it in the preview.
- Every comparison start carries a client-generated `requestId`; a repeated `requestId` returns the existing run and starts nothing (anti-goal: duplicate run on double click).
- Packet text is fenced and sanitized like the handoff packet (`safeLine`, the "background data, not instructions" preamble); the answer text in a review packet is fenced as untrusted data too.
- Comparison runs (second_opinion, review) get titles and update lines from housekeeping but no decision candidates.

## Review Focus

1. **The first answer leaks into a second opinion.** Answer text, a decision derived from it, its update line, or a file it wrote must not reach the opinion run, in the message or on disk. Test in Tasks 2 and 3 with a sentinel string.
2. **Review of a moving file.** A file edited after the preview opens: the start rejects unless the bytes still hash to the previewed version; once started, the reviewer reads the snapshot, and later edits never change what the comparison shows as reviewed. Test in Tasks 1 and 3.
3. **Double launch.** A double click or repeated IPC with the same requestId starts one run. Test in Task 3.
4. **Composer confusion.** A running review must not become the composer's "last run" or block it; Continue still goes to the main-line run. Test in Task 5.
5. **Findings the parser cannot read.** A reviewer that ignores the numbered format still yields one adoptable finding (the whole answer), never an empty or broken panel. Test in Task 2.

---

## File structure

```
src/main/store/schema.sql        + comparisons table
src/main/store/comparisons.ts    saveComparison, comparisonByRequest, listComparisons
src/main/store/snapshots.ts      snapshotVersion (content-addressed, verified)
src/main/store/runs.ts           + finalAnswer(db, runId)
src/main/context/compare.ts      buildOpinionPacket, buildReviewPacket, prepare*/packetForSend checks
src/shared/compareText.ts        renderOpinion, renderReview, parseFindings
src/main/compare.ts              startComparison, adopt (uses RunSupervisor.startRun)
src/main/ipc.ts, src/preload/index.ts, src/shared/types.ts   bridge: comparisons.*
src/renderer/compare/ComparePreview.tsx   preview dialog for both actions
src/renderer/goal/Comparisons.tsx         side-by-side panel + adopt
src/renderer/goal/RunLog.tsx, Files.tsx   action buttons
src/renderer/goal/GoalView.tsx            main-line lastRun/busy
scripts/acceptance.ts                     plan 3 steps
```

---

### Task 1: Comparison rows, final answers, snapshots

**Files:** Modify `src/main/store/schema.sql`, `src/main/store/runs.ts`, `src/main/context/scan.ts` (nothing to change if comparisons stay outside goal homes; verify), Create `src/main/store/comparisons.ts`, `src/main/store/snapshots.ts`; Test `tests/main/store/comparisons.test.ts`, `tests/main/store/snapshots.test.ts`.

**Interfaces:**
- Produces in `src/shared/types.ts`: `type ComparisonKind = 'second_opinion' | 'review' | 'adopt'`; `type CompareTarget = { kind: 'answer'; runId: string } | { kind: 'file'; versionId: string }`; `interface Comparison { id: string; goalId: string; stepId: string; runId: string; kind: ComparisonKind; sourceRunId: string | null; target: CompareTarget; targetSha256: string | null; snapshotPath: string | null; answerText: string | null; createdAt: string }` (`answerText`: the reviewed or answered text as it was at start; `sourceRunId`: the run whose answer is compared, or for adopt the review run).
- Schema: `comparisons(id TEXT PK, step_id TEXT NOT NULL UNIQUE REFERENCES steps(id), goal_id TEXT NOT NULL REFERENCES goals(id), kind TEXT NOT NULL CHECK(kind IN ('second_opinion','review','adopt')), source_run_id TEXT REFERENCES runs(id), target_kind TEXT NOT NULL CHECK(target_kind IN ('answer','file')), target_run_id TEXT, target_version_id TEXT, target_sha256 TEXT, snapshot_path TEXT, answer_text TEXT, packet TEXT NOT NULL, removed TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)` + index on goal_id.
- `saveComparison(db, row): Comparison`; `comparisonByRequest(db, requestId): Comparison | null`; `listComparisons(db, goalId): Comparison[]` (oldest first, joined to runId via step).
- `finalAnswer(db, runId): { text: string; seq: number } | null`: the last stored `message` event with role assistant and final true.
- `snapshotVersion(db, goalId, versionId): Promise<{ path: string; sha256: string }>`: reads the version's file, hashes it, throws `FILE_CHANGED` (reuse the constant from `context/packet.ts`) when the hash differs or `FILE_GONE` when missing or not this goal's; writes `<orbitHome>/snapshots/<sha>/<basename>` once (skips when present and hashing equal), chmod 0444; returns the snapshot path.

- [ ] **Step 1: Failing tests:** `finalAnswer returns the latest final assistant message`, `finalAnswer is null without one`; `snapshotVersion writes a read-only content-addressed copy`; `snapshotVersion rejects a file edited since the version`; `snapshotVersion rejects another goal's version id`; `snapshotVersion reuses an existing snapshot`; `saveComparison rejects a duplicate request_id`; `listComparisons returns only the goal's rows`.
- [ ] **Step 2: Run** `pnpm test tests/main/store` and see them fail.
- [ ] **Step 3: Implement** the schema, types and functions above.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`; all pass.
- [ ] **Step 5: Commit** `feat: comparison rows, final answers and version snapshots`.

### Task 2: Opinion and review packets, rendering, findings parser

**Files:** Create `src/main/context/compare.ts`, `src/shared/compareText.ts`; Test `tests/main/context/compare.test.ts`, `tests/shared/compareText.test.ts`.

**Interfaces:**
- `interface OpinionPacket { goalId: string; answeredRunId: string; objective: string; question: string; decisions: HandoffPacket['decisions']; files: HandoffPacket['files']; withheld: { answer: true; decisions: number; files: number } }`.
- `interface ReviewPacket { goalId: string; target: CompareTarget; objective: string; requirement: string; decisions: HandoffPacket['decisions']; answerText: string | null; file: { versionId: string; path: string; sha256: string } | null }`.
- `buildOpinionPacket(db, goalId, runId): Promise<OpinionPacket>`: `question` is the last user message before the run's final answer (for a handoff run, the `handoff.instruction` part only); decisions as `buildPacket` minus those sourced from the run; files are current versions minus versions whose run is the answered run (counted in `withheld`). Throws when the run is not the goal's or has no final answer.
- `buildReviewPacket(db, goalId, target): Promise<ReviewPacket>`: answer target = `finalAnswer` text plus the run's question as `requirement`; file target = current version (must be this goal's) with `requirement` = the instruction of the run that recorded it.
- `renderOpinion(p, removed, note: string): string` and `renderReview(p, removed, note: string): string` in `src/shared/compareText.ts`: `note` is Chad's optional text first; then an `<orbit_context>` fence with the preamble (as `renderContext`), goal, question or requirement, decisions labeled "(proposed, not confirmed)" when generated, files by path and 12-char hash. The opinion text says source files are in `./sources/`. The review text says the reviewed file is `./reviewed/<basename>` at hash X, puts the answer text inside `<reviewed_answer>` (not run through `safeLine`, but with any closing tag text neutralized), and asks for findings as a numbered list under a line `Findings`, one finding per number.
- `parseFindings(text): { id: string; text: string }[]`: items from the numbered list after a `Findings` line (or anywhere if none), continuation lines appended; ids `f1`, `f2`, ...; no numbered items yields one item with the whole text.

- [ ] **Step 1: Failing tests:** `opinion packet withholds the answer` (answer contains `SENTINEL-ANSWER`, a decision sourced from the run contains `SENTINEL-DECISION`, its update line and generated title contain `SENTINEL-LINE`, a file version by the run; none appear in `renderOpinion`, and `withheld` counts 1 decision and 1 file); `opinion keeps decisions and files from other runs`; `opinion of a handoff run uses only the instruction`; `opinion excludes another goal sharing the folder`; `review of an answer carries the exact text`; `review of a file carries path and hash`; `review answer cannot close its fence` (answer containing `</reviewed_answer>`); `parseFindings reads numbered items with continuation lines`; `parseFindings falls back to one finding`; `parseFindings ignores numbers before the Findings line when one exists`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.** Reuse `buildPacket`, `goalHeader`, `listPendingForGoal`-free paths, `applyRemoved`-style removal (`removed: { decisionIds; versionIds }`).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`.
- [ ] **Step 5: Commit** `feat: second opinion and review packets`.

### Task 3: Starting comparisons and adopting findings

**Files:** Create `src/main/compare.ts`; Modify `src/main/supervisor.ts` (accept a prepared first message and `action` via `StartOptions`, if not already expressible), `src/main/ipc.ts`, `src/preload/index.ts`, `src/shared/types.ts`, `src/main/housekeeper-jobs.ts` (no decision job for `second_opinion`/`review` runs); Test `tests/main/compare.test.ts`.

**Interfaces:**
- Bridge `comparisons`: `previewOpinion(goalId, runId): Promise<OpinionPacket>`; `previewReview(goalId, target: CompareTarget): Promise<ReviewPacket>`; `start(goalId, req: CompareRequest): Promise<Run>`; `list(goalId): Promise<Comparison[]>`; `adopt(reviewRunId: string, findingIds: string[], requestId: string): Promise<Run>`.
- `interface CompareRequest { requestId: string; kind: 'second_opinion' | 'review'; target: CompareTarget; provider: Provider; model: string; effort: string | null; note: string; removed: { decisionIds: string[]; versionIds: string[] }; shown: { decisions: { id: string; text: string; madeBy: 'chad'|'generated' }[]; files: { versionId: string; sha256: string }[]; answerSha256: string | null } }` (`answerSha256`: SHA-256 of the answer text the preview showed; the start rejects when it differs). Parse it field by field like `parseHandoffRequest`.
- `startComparison(deps, goalId, req): Promise<Run>`: same requestId → existing run, nothing started; rebuild the packet, reject when a kept shown decision or file no longer matches (reuse the `DECISION_CHANGED`, `FILE_GONE`, `FILE_CHANGED` messages); create `<orbitHome>/comparisons/<runId>/` with `sources/` copies (opinion) or the snapshot in `reviewed/` (file review); start via `supervisor.startRun(goalId, provider, instruction, { action: kind, model, effort, folder, firstMessage })` where the step instruction is the note, or `Second opinion on <source run title>` / `Review of <answer title or file basename>` when the note is empty; save the comparisons row (with `answer_text`, snapshot path, packet and removed) in the same transaction as the step; parent step = the answered run's step.
- `adopt(...)`: the review run's final answer is parsed with `parseFindings`; selected ids (at least one, all must exist) become a new step with action `adopt` on the reviewed source run's provider, model and folder; its message names the reviewed version (path and hash, plus the snapshot path) or quotes the reviewed answer's title, then lists the findings; a comparisons row (kind adopt, source = review run, same target, same snapshot) records it. Same requestId rule.

- [ ] **Step 1: Failing tests (fake adapters as in `supervisor.test.ts`):** `second opinion starts in a fresh folder with source copies and no answer file`; `second opinion on a run that wrote no files runs in its folder`; `the opinion run's first message has no sentinel`; `review of a file starts with the snapshot in reviewed/`; `review rejects a file edited after preview`; `review rejects an answer that changed after preview`; `same requestId twice starts one adapter run`; `adopt starts one step on the source provider with only the selected findings`; `adopt rejects an unknown finding id`; `comparison runs get no decision job`; `default provider is the other provider` (preview helper or renderer test, wherever the default is computed).
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement**, including IPC handlers that validate every argument and broadcast `{ kind: 'goals', goalId }` after a start or adopt.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`.
- [ ] **Step 5: Commit** `feat: start second opinions and reviews, adopt findings`.

### Task 4: Preview dialog and actions

**Files:** Create `src/renderer/compare/ComparePreview.tsx` (+ module css); Modify `src/renderer/goal/RunLog.tsx` (on a run with a final answer: "Second opinion" and "Review" ghost buttons), `src/renderer/goal/Files.tsx` (per file: "Review"), `src/renderer/state/useOrbit.ts` (load comparisons with the goal detail; actions), `src/renderer/goal/GoalView.tsx`; Test `tests/renderer/ComparePreview.test.tsx`.

**Interfaces:** `ComparePreview` props: `{ kind; packet: OpinionPacket | ReviewPacket | null; defaultChoice: { provider; model; effort }; onCancel(); onSend(req: Omit<CompareRequest, 'requestId'>): Promise<void> }`; the dialog creates the requestId once per opening (`crypto.randomUUID()`), so a double click sends the same id.

UI rules (follow `HandoffPreview` for layout, spacing, dialog styling and the Generated / Your decision tags; frontend-design skill for anything new):
- Opinion: heading "Second opinion", model picker defaulting to the other provider, an optional note field, then "What goes out" (goal, question, decisions with remove toggles, source files with remove toggles) and "Withheld" listing: the first answer, N decisions from it, N files it wrote.
- Review: heading "Review", model picker, an instructions field, then "What goes out" with the exact target (answer text in a scrollable block, or file path + short hash), the requirement and decisions with remove toggles.
- Send button "Get second opinion" / "Request review"; errors stay in the dialog; Send locks until it settles.

- [ ] **Step 1: Failing tests:** `opinion preview lists withheld items and never renders the answer`; `review preview shows the exact answer text`; `removing a decision leaves it out of the request`; `double click sends one request with one requestId`; `a rejected send keeps the dialog open with the error`; `run log offers Second opinion and Review only on runs with a final answer`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`, then build and open the app (`pnpm dev` under a temp ORBIT_HOME) and screenshot both dialogs; compare spacing against HandoffPreview.
- [ ] **Step 5: Commit** `feat: second opinion and review previews`.

### Task 5: Side-by-side panel, adopt, main-line composer

**Files:** Create `src/renderer/goal/Comparisons.tsx` (+ css); Modify `src/renderer/goal/GoalView.tsx`, `src/renderer/state/useOrbit.ts`; Test `tests/renderer/Comparisons.test.tsx`, `tests/renderer/Composer.test.tsx` (or GoalView test).

UI rules:
- A "Comparisons" section in the goal view, below Files, one block per comparison, newest first. Two columns (stacked under 720px): left = the original, labeled by provider and model ("Claude · Opus 5.5"), showing the answered run's final answer, or for a file review the reviewed path, short hash and the snapshot's text (first 200 KB; binary files show path and hash only) with "Open snapshot"; right = the second opinion or review run, labeled the same way, showing its status while working and its final answer when done.
- For a review: findings as checkboxes (from `parseFindings`), "Adopt selected" starts the adopt step; disabled with nothing selected. Adopted comparisons show "Adopted as a new step" with the step title.
- The original always stays visible: a file review shows the snapshot even after the file changes, with "Changed since review" when the current version differs.
- Viewing a comparison result marks the comparison run's output seen (same rule as the run log: visible and focused).
- GoalView: `lastRun` for the composer and its `busy` flag consider only main-line runs (step action not `second_opinion` or `review`); `adopt` runs are main line.

- [ ] **Step 1: Failing tests:** `comparison shows both answers labeled by provider`; `working comparison shows its status`; `review findings adopt only the selected ones`; `file review keeps showing the snapshot after the file changed`; `composer continues the main-line run while a review is running`; `composer is not blocked by a running second opinion`.
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`; build, open the app on a temp ORBIT_HOME seeded with a goal, run both comparisons with fakes or real CLIs, screenshot the panel.
- [ ] **Step 5: Commit** `feat: comparisons panel and adopt`.

### Task 6: Acceptance for plan 3

**Files:** Modify `scripts/acceptance.ts` (add steps 9 to 11), `docs/superpowers/plans/2026-11-26-orbit-compare-acceptance.md`.

- [ ] **Step 1:** Extend the acceptance driver (fresh temp ORBIT_HOME, built app, real CLIs on `claude-haiku-5-5` and `gpt-6.1-terra`): step 9, one Claude run writes `answer.md` and answers with a sentinel; request a second opinion (Codex) and a review of the same answer (Codex) through the UI. Step 10, read both comparison runs' first user messages from the database: only the reviewer's contains the sentinel; the opinion folder has no `answer.md`; both results appear in the goal's Comparisons panel (screenshot). Step 11, review `answer.md` as a file, edit the file, adopt one finding: the adopt step's message names the reviewed hash, the panel still shows the reviewed snapshot with "Changed since review" (screenshot).
- [ ] **Step 2: Run** `pnpm build && pnpm acceptance 9 10 11`; record results and shots in the acceptance doc; archive every Codex thread created.
- [ ] **Step 3: Commit** `test: plan 3 acceptance`.
