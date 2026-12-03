# Orbit Context Implementation Plan (plan 2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Orbit keeps a goal's context (decisions, current files, open questions) and carries it across providers: a housekeeping model titles steps and proposes decisions, Chad confirms them, and "Hand off to" starts the other agent with a previewed packet of exactly that goal's context.

**Architecture:** A `Housekeeper` service in main runs small, read-only, labeled-generated model calls through the installed CLIs (Claude `-p` one-shot or a Codex ephemeral thread). A bake-off script compares Claude Haiku and GPT-6.1 Terra on Chad's real transcripts so he picks the backend. Artifacts are versioned by SHA-256 at turn end. Decisions are candidates until Chad confirms. A pure context builder assembles handoff packets from one goal only; the renderer previews and edits them before the run starts.

**Tech Stack:** as plan 1 (Electron, TypeScript strict, `node:sqlite`, React 19, vitest, `@section/design-system`).

**Spec:** `docs/superpowers/specs/2026-11-25-orbit-design.md` (sections 6, 7 "Context builder", "Artifacts and versions", 10a), with `docs/brief.md` ("Hand off to", shared context, handoff record, acceptance case 2) and `docs/superpowers/plans/2026-11-25-orbit-core-rulings.md`.

**Scope:** design build-order steps 5 (bake-off), 6 (decisions and connector lookup), 7 (handoff). Out of scope (plan 3): second opinion, review, search, outside sessions, recovery beyond plan 1.

## Global Constraints

- Everything in plan 1's Global Constraints still binds (binaries, data root, ORBIT_HOME in tests, default models and permission profiles, no em dashes, design-system tokens, white backgrounds, commit trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`).
- Housekeeping calls never write: Claude backend runs `claude -p` with `--permission-mode dontAsk` and `--permission-prompts none` (anything not allowed is denied before it runs), `--disallowedTools Bash,Write,Edit,MultiEdit,NotebookEdit`, and an `--allowedTools` list of read-only connector tools built per server from `claude mcp list` (verified live in Task 1); connector lookups always use the Claude backend; Codex backend runs `thread/start` with `ephemeral: true`, `sandbox: "read-only"`, `approvalPolicy: "never"`.
- Housekeeping candidates: Claude `claude-haiku-5-5`; Codex `gpt-6.1-terra`. The chosen backend is the setting `housekeeping.backend` (`claude` | `codex`); unset means housekeeping is off and every feature that needs it degrades to its plain form (truncated title, no candidates) with no error.
- Every generated string is stored with `made_by = 'generated'` and shown with a visible "Generated" label until Chad confirms or edits it. Chad's own decisions show "Your decision".
- A handoff packet contains only items whose `goal_id` equals the goal being handed off (anti-goal: another goal's files or decisions in a handoff).
- Housekeeping call timeout 60s; a failure or timeout is logged and leaves the plain form, never blocks a run or the UI.
- Bake-off reads Chad's local transcripts (`~/.claude/projects/**/*.jsonl`, `~/.codex/sessions/**`) read-only, writes its report under `~/Documents/orbit/bakeoff/`, never into the repo.

## Review Focus

1. **Generated text presented as Chad's.** A candidate decision, title or update line must never render without the Generated label, and the handoff packet must label generated items as generated. Test in Tasks 5 and 7.
2. **Cross-goal leakage.** Two goals sharing a project folder: goal A's handoff must not include goal B's decisions or artifact versions even for the same path. Test in Task 6.
3. **Housekeeping writes or messages someone.** A connector lookup must not be able to send Slack, email or create Linear issues. Test in Task 1 (denied write tool) and verify live once.
4. **Housekeeping slows the run.** Title and decision calls run after the event is stored, off the run's path; a hung housekeeping call never delays status or events. Test in Task 4.
5. **Artifact version drift.** A file edited after a handoff preview opens: the packet sends the hash shown in the preview, and if the file changed since, the preview says so before sending. Test in Task 7.

---

## File structure

```
src/main/housekeeping/
  types.ts            HousekeepingTask, HousekeepingResult, Housekeeper
  claude.ts           ClaudeHousekeeper (claude -p one-shot, JSON output)
  codex.ts            CodexHousekeeper (ephemeral Terra thread, outputSchema)
  prompts.ts          task prompts + JSON schemas (title, update, decision, lookup)
  index.ts            createHousekeeper(settings) -> Housekeeper | null
src/main/store/
  schema.sql          + artifacts, artifact_versions, decisions, handoffs
  artifacts.ts        recordVersions, currentVersions(goalId)
  decisions.ts        addCandidate, confirm, edit, dismiss, addOwn, listForGoal
  handoffs.ts         saveHandoff
src/main/context/
  scan.ts             files changed in a run (home folder scan + tool paths)
  packet.ts           buildPacket(goalId, opts) (pure over store reads), renderPacket(packet) -> text
src/main/housekeeper-jobs.ts  after-turn jobs: title, update line, decision candidate, artifact versions
scripts/bakeoff.ts    pnpm bakeoff
src/renderer/goal/Decisions.tsx, Files.tsx
src/renderer/composer/HandoffPreview.tsx
src/shared/types.ts   + Decision, ArtifactVersion, HandoffPacket, bridge additions
```

---

### Task 1: Housekeeper service with both backends

**Files:** Create `src/main/housekeeping/{types,claude,codex,prompts,index}.ts`; Test `tests/main/housekeeping/*.test.ts`, `tests/live/housekeeping.live.test.ts`.

**Interfaces:**
- Produces: `type HousekeepingTask = 'title' | 'update' | 'decision' | 'lookup'`; `interface HousekeepingResult<T> { value: T; model: string; backend: 'claude'|'codex'; ms: number }`; `interface Housekeeper { run<T>(task: HousekeepingTask, input: string, opts?: { folder?: string }): Promise<HousekeepingResult<T>> }`; `createHousekeeper(backend: 'claude'|'codex'|null, deps): Housekeeper | null`.
- Output shapes (prompts.ts, JSON): title `{ title: string }` (max 60 chars); update `{ line: string }` (max 90 chars); decision `{ status: 'decided'|'unclear'|'none', text: string|null }`; lookup `{ text: string|null, evidence: { label: string; url: string }[] }`.

- [ ] **Step 1: Live probes (record in docs/feasibility.md, "Housekeeping" section):** (a) `claude -p --output-format json --model claude-haiku-5-5 --permission-prompts none --disallowedTools ...` returns parseable JSON and how the result text is wrapped; (b) whether `--allowedTools` accepts MCP wildcard patterns (e.g. `mcp__*__search*`, `mcp__*__list*`, `mcp__*__get*`, `mcp__*__read*`) and that a write tool such as a Slack send is denied with no prompt; (c) Codex `turn/start` with `outputSchema` on an ephemeral `gpt-6.1-terra` thread returns schema-shaped JSON; (d) whether the Codex ephemeral thread can call any connector read tool headless. Archive any non-ephemeral Codex thread created.
- [ ] **Step 2: Failing tests (fakes for both CLIs):** `claude housekeeper parses the JSON result into the task shape`; `codex housekeeper sends outputSchema and ephemeral read-only thread`; `malformed model output rejects with a clear error`; `timeout after 60s rejects and kills the child`; `createHousekeeper(null) returns null`; `lookup on the claude backend passes only read-only allowedTools and disallows write tools`.
- [ ] **Step 3:** Run, expect FAIL. **Step 4:** Implement. **Step 5:** Run, expect PASS.
- [ ] **Step 6: Live test** (`ORBIT_LIVE=1`): each backend titles the instruction "Check the RFP answers against the vendor workbook" and returns a non-empty title under 60 chars. Expected: PASS.
- [ ] **Step 7:** Commit `feat: housekeeper service with claude and codex backends`.

### Task 2: Bake-off

**Files:** Create `scripts/bakeoff.ts` (`pnpm bakeoff`), `scripts/bakeoff/report.html.ts`; Test `tests/scripts/bakeoff.test.ts`.

**Interfaces:**
- Consumes: `createHousekeeper` (Task 1).
- Produces: `~/Documents/orbit/bakeoff/<date>/report.html` and `results.json`.

Behavior: sample 12 recent sessions (6 Claude from `~/.claude/projects`, 6 Codex from `~/.codex/sessions`), excluding Orbit's own probe folders and tmp paths. For each, extract the first user message and the last assistant message. Run `title` on the first message, `update` and `decision` on the last message, on both backends, sequentially per session, both backends in parallel. Report: one row per session per task, the two outputs side by side unlabeled as A/B (randomized per row, mapping in results.json), latency per call, and a pick control per row plus an overall pick that writes the choice into the report's local results file. The script prints the report path.

- [ ] **Step 1: Failing tests:** `session sampler skips orbit probe and tmp folders`; `extracts first user and last assistant text from a claude jsonl fixture and a codex rollout fixture`; `report randomizes A/B per row and records the mapping`.
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Run `pnpm bakeoff` for real. Expected: report written, 72 outputs (12 sessions x 3 tasks x 2 backends) or a clear per-call error. Commit `feat: housekeeping bake-off script` (the report itself is not committed).
- [ ] **Step 6 (controller):** Give Chad the report link and ask for the pick. Do not block: continue with Task 3. Tasks 4 and 5 run with `housekeeping.backend` from the setting; until Chad picks, tests use fakes and live checks use the backend he picks.

### Task 3: Artifact versions

**Files:** Modify `src/main/store/schema.sql`; Create `src/main/store/artifacts.ts`, `src/main/context/scan.ts`; Test `tests/main/store/artifacts.test.ts`, `tests/main/context/scan.test.ts`.

**Interfaces:**
- Schema: `artifacts(id PK, goal_id FK, path TEXT, UNIQUE(goal_id, path))`, `artifact_versions(id PK, artifact_id FK, sha256 TEXT, size INT, run_id FK, recorded_at INT, UNIQUE(artifact_id, sha256))`.
- Produces: `recordVersions(db, goalId, runId, paths: string[]): ArtifactVersion[]` (hashes each existing file; a hash already recorded for that artifact is not duplicated); `currentVersions(db, goalId): ArtifactVersion[]` (latest version per artifact whose file still exists, flag `changedSince` when the on-disk hash differs); `filesChangedInRun(run, events): string[]` (goal home folder: files under the home with mtime >= run start; any folder: paths from Claude Write/Edit/MultiEdit/NotebookEdit tool inputs and Codex fileChange items, resolved absolute, de-duplicated, ignoring `.git/`, `node_modules/`).
- `ArtifactVersion { id; artifactId; goalId; path; sha256; size; runId; recordedAt; changedSince: boolean }` in shared/types.ts.

- [ ] **Step 1: Failing tests:** `records a version per changed file and skips an identical hash`; `currentVersions returns the latest version and flags a file changed on disk`; `scan finds files written in the home folder since run start`; `scan includes tool-reported paths in a project folder and ignores node_modules`; `two goals sharing a folder keep separate artifacts` (Review Focus 2).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat: artifact versions recorded per run`.

### Task 4: After-turn jobs (title, update line, decision candidate, artifacts)

**Files:** Create `src/main/housekeeper-jobs.ts`, `src/main/store/decisions.ts`; Modify `src/main/supervisor.ts` (emit a `turnCompleted(run)` hook after the transaction), `src/main/store/schema.sql`, `src/main/index.ts`; Test `tests/main/housekeeper-jobs.test.ts`, `tests/main/store/decisions.test.ts`.

**Interfaces:**
- Schema: `decisions(id PK, goal_id FK, text TEXT, state TEXT CHECK(state IN ('candidate','confirmed','dismissed')), made_by TEXT CHECK(made_by IN ('chad','generated')), source_run_id TEXT, evidence JSON, created_at INT, updated_at INT)`; `runs.generated_title TEXT`, `runs.update_line TEXT`.
- Produces (decisions.ts): `addCandidate(db, {goalId, runId, text, evidence})`, `addOwn(db, goalId, text)` (confirmed, made_by chad), `confirm(db, id, text?)` (editing the text sets made_by chad), `dismiss(db, id)`, `listForGoal(db, goalId)`.
- Produces (jobs): `class HousekeeperJobs { constructor(db, getHousekeeper: () => Housekeeper | null, broadcast); onRunStarted(run); onTurnCompleted(run) }`. onRunStarted: title job (sets runs.generated_title). onTurnCompleted: record artifact versions (no model needed), then update job on the final assistant message (sets runs.update_line), then decision job: `decided` -> addCandidate; `unclear` -> lookup job with connectors (claude backend for lookup if the chosen backend cannot reach connectors, per Task 1 probe (d)), then addCandidate with evidence if text came back; `none` -> nothing. Jobs are queued per goal, run one at a time, never awaited by the supervisor.
- Status summary uses the plain `title` (final-review ruling: generated titles appear only beside their Generated tag, in the run header and the card update line); the board card's latest-update line uses `update_line` when present.

- [ ] **Step 1: Failing tests (fake housekeeper):** `turn completion records artifacts then queues update and decision`; `decided result adds one candidate labeled generated`; `unclear result runs lookup and stores its evidence`; `none adds nothing`; `housekeeper null leaves plain title and no candidate`; `a hung housekeeping call does not delay supervisor events or status` (Review Focus 4: supervisor test finishes while the fake never resolves); `editing a candidate's text makes it Chad's decision`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat: after-turn housekeeping jobs and decision candidates`.

### Task 5: Decisions and files UI

**Files:** Create `src/renderer/goal/Decisions.tsx`, `src/renderer/goal/Files.tsx`; Modify `GoalView.tsx`, `RunLog.tsx`, `Board.tsx`, `src/shared/types.ts` (bridge: `decisions.{list, addOwn, confirm, dismiss}`, `artifacts.current(goalId)`), `src/main/ipc.ts`, `src/preload/index.ts`, fixture bridge; Test `tests/renderer/Decisions.test.tsx`, `tests/renderer/Files.test.tsx`.

Behavior: goal view order per brief: summary and pending cards, then Decisions (confirmed first, "Your decision"; candidates below with Confirm, Edit, Dismiss and a "Generated" tag; evidence links open externally via shell.openExternal through a new `orbit:openExternal` IPC that only accepts http(s)), then Files (current versions, path relative to the run folder, "Changed since" tag), then the run log. A "Record a decision" text field adds Chad's own. Run headers and board cards show generated titles and update lines with a small "Generated" tag. Copy is sentence case and verbatim.

- [ ] **Step 1: Failing tests:** `candidate renders with Generated tag and three actions`; `confirm moves it to Your decisions`; `edit then confirm stores Chad's text`; `record a decision adds a confirmed one`; `files list shows changed-since tag`; `generated title shows its tag in the run header and card` (Review Focus 1); `openExternal rejects non-http urls` (main test).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Fixture screenshots (browser pane): goal with candidates, confirmed decisions, files. Commit `feat: decisions and files in the goal view`.

### Task 6: Context packet

**Files:** Create `src/main/context/packet.ts`, `src/main/store/handoffs.ts`; Modify schema; Test `tests/main/context/packet.test.ts`.

**Interfaces:**
- `interface HandoffPacket { goalId; objective: string; decisions: { id; text; madeBy: 'chad'|'generated' }[]; openQuestions: { id; text }[]; files: { versionId; path; sha256; changedSince: boolean }[]; fromRunId: string | null; instruction: string }`.
- `buildPacket(db, goalId, { fromRunId, instruction }): HandoffPacket`: objective = goal title plus the goal's first instruction; decisions = confirmed (madeBy chad) plus candidates (madeBy generated); openQuestions = open pending questions of the goal; files = currentVersions(goalId).
- `renderPacket(packet, removed: { decisionIds: string[]; versionIds: string[] }): string`: the first user message: the instruction first, then "Context from Orbit" sections; generated decisions prefixed "(proposed, not confirmed)"; files listed as absolute paths with short hash.
- Schema `handoffs(id PK, step_id FK, from_run_id, packet JSON, removed JSON, created_at)`; `saveHandoff(db, ...)`.

- [ ] **Step 1: Failing tests:** `packet includes only this goal's decisions and files when two goals share a folder` (Review Focus 2); `generated decisions are marked proposed in the rendered text` (Review Focus 1); `removed items are absent from the rendered text`; `dismissed candidates never appear`; `instruction comes first`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat: handoff context packet`.

### Task 7: Hand off to... with preview

**Files:** Create `src/renderer/composer/HandoffPreview.tsx`; Modify `Composer.tsx`, `send.ts`, `src/main/supervisor.ts` (`startRun` accepts `handoff?: { fromRunId; removed }` and sends `renderPacket` as the first message, recording the handoff and `steps.parent_step_id`), `ipc.ts`, preload, `src/shared/types.ts` (bridge `runs.previewHandoff(goalId, fromRunId)`); Test `tests/renderer/HandoffPreview.test.tsx`, `tests/main/handoff.test.ts`.

Behavior: when the goal has a prior run and Chad picks the other provider via New run, the primary button reads "Hand off to <Codex|Claude>". Sending first opens the preview: instruction, decisions (each removable), open questions, files (each removable, "Changed since" warning when the on-disk hash differs from the version shown). "Send" starts the run with the packet; the run log shows "Handed off from <provider> run" linking the source run. A plain New run on the same provider stays a plain start.

- [ ] **Step 1: Failing tests:** `switching provider shows Hand off to`; `preview lists decisions and files and removing one excludes it`; `changed-since file shows a warning and the hash shown is the hash sent` (Review Focus 5); `startRun with handoff sends the rendered packet as the first message and records the handoff and parent step`; `same-provider new run sends no packet`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Fixture screenshots of the preview. Commit `feat: hand off to the other agent with a previewed packet`.

### Task 8: Acceptance for plan 2

**Files:** Extend `scripts/acceptance.ts` with steps 6 to 8; append results to `docs/superpowers/plans/2026-11-25-orbit-context-acceptance.md`.

- [ ] **Step 6:** Goal "Vendor RFP"; Claude (Opus 5.5) writes `answers.md` with two answers; housekeeping (Chad's chosen backend) produces a generated title and a decision candidate within 90s, or the doc records "no decision found" with the model output. Confirm one decision with edited text.
- [ ] **Step 7:** Second goal "Other goal" in the same folder records its own decision. Hand off "Vendor RFP" to Codex (GPT-6.2 Sol): preview shows only Vendor RFP's decision and `answers.md` version; send; Codex's first message (from the stored user event) contains the decision text and the hash, and not Other goal's decision. Archive the Codex thread.
- [ ] **Step 8:** Edit `answers.md` on disk, reopen the preview: "Changed since" shows; record PASS/FAIL. Then `pnpm test && pnpm typecheck && ORBIT_LIVE=1 pnpm test:live`. Commit `docs: plan 2 acceptance results`.
