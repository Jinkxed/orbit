# Orbit Core Implementation Plan (plan 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A macOS Electron app where Chad creates goals, starts and continues live Claude Code and Codex runs from a goal, and sees each goal's status (Working, Needs you, Ready to review) update itself on tabs and a board.

**Architecture:** Electron main process owns a SQLite store, a run supervisor, and two provider adapters that drive the installed CLIs (`claude` stream-json, `codex app-server` JSON-RPC). Adapters emit normalized events; a pure status engine turns a goal's runs and pending requests into a status and summary line. The React renderer talks to main over a typed preload bridge.

**Tech Stack:** Electron (latest stable), electron-vite, React 19, TypeScript (strict), `node:sqlite` (`DatabaseSync`), vitest + @testing-library/react, pnpm, `@section/design-system` linked from `../section/packages/design-system`.

**Spec:** `docs/superpowers/specs/2026-11-25-orbit-design.md` (read with `docs/brief.md` and `docs/feasibility.md`).

**Scope of this plan:** design build-order steps 1 to 4 (skeleton, Codex adapter, Claude adapter, status with questions and approvals). Plan 2 covers the housekeeping bake-off, decisions, and handoff. Plan 3 covers second opinion, review, recovery, search, and outside sessions. Out of scope here: handoff packets, decisions, artifacts versioning, search, outside-session detection.

## Global Constraints

- TypeScript only; no Express; no Agent SDK; no API keys. Drive `claude` and `codex` CLIs directly.
- Codex binary: `/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`, overridable by env `ORBIT_CODEX_BIN`. Never the Homebrew build.
- Claude binary: `claude` on PATH (resolved via login shell `zsh -lc 'command -v claude'` at startup), overridable by env `ORBIT_CLAUDE_BIN`.
- Codex `clientInfo.name` is `"orbit"`.
- Data root: `~/Documents/orbit/`; database `~/Documents/orbit/orbit.db`; goal home folders `~/Documents/orbit/projects/<goal-slug>/`. Override root with env `ORBIT_HOME` (tests always set it to a temp dir).
- Never write to `~/Library/Application Support/Claude/**` or `~/.codex/*.sqlite`.
- Default models: Claude `claude-opus-5-5` effort `high`; Codex `gpt-6.2-sol`. Picker order: Opus 5.5, GPT-6.2 Sol, GPT-6.2 Astra, then "More" (Fable 5.2, Sonnet 5.5, Haiku 5.5, other Codex `model/list` entries).
- Default permission profile `auto`: Claude `--permission-mode auto --permission-prompts host --permission-prompt-tool stdio`; Codex `approvalPolicy: "on-request"`, `approvalsReviewer: "auto_review"`, `sandbox: "workspace-write"`. Profile `full`: Claude `--permission-mode bypassPermissions`; Codex `approvalPolicy: "never"`, `sandbox: "danger-full-access"`.
- Debug switch `ORBIT_FORCE_PROMPTS=1` (tests and acceptance only): Claude `--permission-mode default`, Codex `approvalPolicy: "untrusted"`, `approvalsReviewer: "user"`, so approval prompts can be exercised.
- Goal statuses, exact strings: `ready`, `working`, `needs_you`, `ready_to_review`, `done`. Board column labels: Ready, Working, Needs you, Ready to review, Done.
- Only Chad sets `done`. A run ending never sets a goal to `done`.
- No em dashes in UI copy, code comments, or commit messages.
- Visual rules: white backgrounds, no gratuitous cards or grey fills, design-system tokens only.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Duplicate answer to one request** (double click, or the same server request redelivered): exactly one response is sent to the CLI; the second is a no-op. Test in Task 8.
2. **CLI process dies mid-run** (crash, kill, sleep/wake): the run shows `failed` with the stderr tail, or "Last seen working <time>" if the process is alive but silent; the goal is never shown as finished. Tests in Tasks 6 and 7.
3. **Message sent while a run is mid-turn**: Codex uses `turn/steer`; Claude queues the message on stdin and it is delivered after the current turn; the composer never launches a second process for the same run. Tests in Tasks 6, 7, 9.
4. **Goal titles that collide or contain path characters** ("RFP / Q4", two goals named the same): slugs are filesystem-safe and unique (`rfp-q4`, `rfp-q4-2`), and home folders never escape `projects/`. Test in Task 3.
5. **CLI binary missing or not signed in**: starting a run shows a specific, actionable error on the run ("codex not found at ...", "claude is not logged in") instead of hanging. Tests in Tasks 6 and 7.

---

## File structure

```
orbit/
  package.json, electron.vite.config.ts, tsconfig*.json, vitest.config.ts, postcss.config.mjs
  src/shared/
    types.ts            Goal, Run, Provider, GoalStatus, NormalizedEvent, PendingRequest, RunConfig
    status.ts           deriveGoalStatus (pure)
    models.ts           MODEL_CATALOG, defaults, picker order
    slug.ts             slugify, uniqueSlug
  src/main/
    index.ts            app bootstrap, window, wiring
    paths.ts            orbitHome(), dbPath(), goalHome(slug)
    store/db.ts         openDb(path), migrate()
    store/schema.sql    tables for this plan
    store/goals.ts      goal repository
    store/runs.ts       run, event, pending-request repository
    supervisor.ts       RunSupervisor: owns adapters, persists events, broadcasts changes
    providers/types.ts  ProviderAdapter interface
    providers/fake.ts   FakeAdapter for tests
    providers/codex/binary.ts, rpc.ts, adapter.ts, protocol/ (generated, committed)
    providers/claude/binary.ts, stream.ts, adapter.ts
    ipc.ts              typed handlers
  src/preload/index.ts  window.orbit bridge (typed)
  src/renderer/
    main.tsx, App.tsx
    state/useOrbit.ts   subscribes to main broadcasts
    tabs/GoalTabs.tsx   top strip + left rail
    board/Board.tsx
    goal/GoalView.tsx, goal/RunLog.tsx, goal/PendingCard.tsx
    composer/Composer.tsx, composer/ModelPicker.tsx
    fixtures/goals.fixture.ts (labeled "fixture" in UI)
  tests/ (mirrors src; *.live.test.ts run only with ORBIT_LIVE=1)
```

---

### Task 1: Scaffold app with design system

**Files:**
- Create: `package.json`, `electron.vite.config.ts`, `tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`, `vitest.config.ts`, `postcss.config.mjs`, `.gitignore`, `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/main.tsx`, `src/renderer/App.tsx`, `src/renderer/index.html`
- Test: `tests/renderer/App.test.tsx`

**Interfaces:**
- Produces: `pnpm dev`, `pnpm build`, `pnpm test`, `pnpm test:live`, `pnpm typecheck` scripts; `window.orbit` placeholder typed in `src/preload/index.ts`.

- [ ] **Step 1:** `git init` in `~/Documents/github/orbit` (docs/ already present). Scaffold electron-vite React-TS by hand (no template network fetch needed beyond pnpm install). Dependencies: `"@section/design-system": "link:../section/packages/design-system"` plus its peers `react`, `react-dom`, `react-router-dom`, `@radix-ui/react-checkbox`, `@radix-ui/react-dialog`, `@radix-ui/react-toggle-group`, `lucide-react`. `postcss.config.mjs`: `import ds from '@section/design-system/postcss'; export default { plugins: ds() }`. Import `@section/design-system/styles.css` in `main.tsx`.
- [ ] **Step 2: Write the failing test** `App renders the Orbit shell`: render `<App />`, assert `getByRole('main')` exists and `getByText('Orbit')` is present.
- [ ] **Step 3:** Run `pnpm test tests/renderer/App.test.tsx`. Expected: FAIL (App not implemented).
- [ ] **Step 4:** Implement `App` rendering a `<main>` with the wordmark text "Orbit" using design-system `Text`.
- [ ] **Step 5:** Run `pnpm test && pnpm typecheck && pnpm build`. Expected: all pass; `out/` produced.
- [ ] **Step 6:** Run `pnpm dev`, screenshot the window. Expected: white window titled Orbit, design-system font applied.
- [ ] **Step 7:** Commit `chore: scaffold Orbit electron app with design system`.

### Task 2: SQLite store and paths

**Files:**
- Create: `src/main/paths.ts`, `src/main/store/db.ts`, `src/main/store/schema.sql`
- Test: `tests/main/store/db.test.ts`

**Interfaces:**
- Produces: `orbitHome(): string`, `dbPath(): string`, `goalHome(slug: string): string`, `openDb(file: string): DatabaseSync` (runs `migrate`, enables WAL and foreign keys).

Schema (this plan's tables): `goals(id TEXT PK, title, slug UNIQUE, icon, color, tab_position INT, tab_open INT, home_folder, done_at, created_at, updated_at)`, `steps(id PK, goal_id FK, instruction, action TEXT, parent_step_id, created_at)`, `runs(id PK, step_id FK, goal_id FK, provider, model, effort, permission_profile, folder, native_ref, origin TEXT DEFAULT 'orbit', status, error, started_at, last_event_at, ended_at, output_seen_at)`, `events(run_id FK, seq INT, type, payload JSON, at, PK(run_id, seq))`, `pending_requests(id PK, run_id FK, provider_request_id, kind TEXT, prompt JSON, state TEXT, answer JSON, created_at, answered_at, UNIQUE(run_id, provider_request_id))`, `settings(key PK, value JSON)`.

- [ ] **Step 0:** Verify Electron's bundled Node supports `node:sqlite`: `pnpm exec electron -e "console.log(process.versions.node, typeof require('node:sqlite').DatabaseSync)"`. Expected: Node >= 22.13 and `function`. If not, stop and report; do not switch libraries silently.
- [ ] **Step 1: Failing tests:** `migrate creates all tables` (query `sqlite_master`, expect the six names); `pending_requests rejects duplicate provider_request_id per run` (second insert throws `SQLITE_CONSTRAINT`); `goalHome never escapes projects` (`goalHome('../x')` throws).
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Commit `feat: sqlite store and orbit paths`.

### Task 3: Goals repository, slugs, IPC

**Files:**
- Create: `src/shared/types.ts`, `src/shared/slug.ts`, `src/main/store/goals.ts`, `src/main/ipc.ts`; modify `src/preload/index.ts`
- Test: `tests/shared/slug.test.ts`, `tests/main/store/goals.test.ts`

**Interfaces:**
- Produces (shared/types.ts): `type GoalStatus = 'ready'|'working'|'needs_you'|'ready_to_review'|'done'`; `interface Goal { id; title; slug; icon; color; tabPosition: number; tabOpen: boolean; homeFolder: string; doneAt: string|null; status: GoalStatus; summary: string }`.
- Produces (goals.ts): `createGoal(db, {title, icon, color}): Goal` (creates home folder), `listGoals(db): Goal[]` ordered by `tab_position`, `updateGoal(db, id, patch)`, `reorderTabs(db, orderedIds: string[])`, `setTabOpen(db, id, open)`, `markDone(db, id)`, `reopen(db, id)`.
- Produces (slug.ts): `slugify(title: string): string`, `uniqueSlug(base: string, taken: Set<string>): string`.
- Produces (preload): `window.orbit.goals.{list, create, update, reorder, setTabOpen, markDone, reopen}` and `window.orbit.settings.{get, set}`; `window.orbit.onChange(cb)` for broadcasts.

- [ ] **Step 1: Failing tests:** `slugify('RFP / Q4') === 'rfp-q4'`; `uniqueSlug('rfp-q4', new Set(['rfp-q4'])) === 'rfp-q4-2'`; `slugify('..') ` yields non-empty safe slug `goal`; `createGoal makes ~/Documents/orbit/projects/<slug>` (ORBIT_HOME temp); `reorderTabs persists order across reopen of db`; `closing a tab keeps the goal in listGoals`; `markDone then reopen clears doneAt`.
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Commit `feat: goals repository, slugs and ipc`.

### Task 4: Status engine

**Files:**
- Create: `src/shared/status.ts`
- Test: `tests/shared/status.test.ts`

**Interfaces:**
- Produces: `deriveGoalStatus(input: StatusInput, now: Date): { status: GoalStatus; summary: string }` where `StatusInput = { doneAt: string|null; runs: Array<{ id; title: string; status: RunStatus; lastEventAt: string|null; endedAt: string|null; hasOutput: boolean; outputSeenAt: string|null }>; pending: Array<{ runId; kind: 'approval'|'question'; state: 'open'|'answered'|'expired' }> }`, `type RunStatus = 'starting'|'running'|'idle'|'completed'|'failed'|'interrupted'`, and `STALE_AFTER_MS = 5 * 60_000`.

Precedence: `doneAt` set -> `done`; any open pending -> `needs_you`; any run `starting|running` -> `working`; any run with `hasOutput && !outputSeenAt` -> `ready_to_review`; else `ready`. Summary joins per-run phrases with ` · `, active first: running -> "<title> running", stale running (no event for `STALE_AFTER_MS`) -> "<title> last seen working <h:mm a>", open pending -> "<title> needs you", unseen output -> "<title> ready", failed -> "<title> failed".

- [ ] **Step 1: Failing tests (each a named `it`):** two open pendings, answer one, still `needs_you`; answer both, recompute to `working` because another run runs; all runs completed with unseen output -> `ready_to_review` and summary "Workbook check ready"; output seen -> `ready`; run completed does not yield `done`; `doneAt` wins over open pending; stale running run summary contains "last seen working" and status stays `working`; failed run with no others -> `ready` with summary "Draft failed"; mixed: "Workbook check running · Draft ready".
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Commit `feat: pure goal status engine`.

### Task 5: Provider contract, run repository, supervisor with fake adapter

**Files:**
- Create: `src/main/providers/types.ts`, `src/main/providers/fake.ts`, `src/main/store/runs.ts`, `src/main/supervisor.ts`, `src/shared/models.ts`
- Test: `tests/main/supervisor.test.ts`

**Interfaces:**
- Produces (providers/types.ts):
  ```ts
  type Provider = 'claude' | 'codex'
  interface RunConfig { runId: string; folder: string; model: string; effort?: string; permissionProfile: 'auto'|'full'; nativeRef?: string }
  type NormalizedEvent =
    | { type: 'run.started'; nativeRef: string }
    | { type: 'message'; role: 'assistant'|'user'; text: string; final: boolean }
    | { type: 'tool.started'; name: string; summary: string }
    | { type: 'request.opened'; providerRequestId: string; kind: 'approval'|'question'; prompt: unknown }
    | { type: 'request.closed'; providerRequestId: string }
    | { type: 'turn.completed' }
    | { type: 'run.failed'; message: string }
    | { type: 'heartbeat' }
  interface ProviderAdapter {
    readonly provider: Provider
    start(cfg: RunConfig, firstMessage: string): Promise<{ nativeRef: string }>
    send(runId: string, text: string): Promise<void>   // steer or queue if mid-turn
    resume(cfg: RunConfig & { nativeRef: string }): Promise<void>
    interrupt(runId: string): Promise<void>
    answer(runId: string, providerRequestId: string, answer: RequestAnswer): Promise<void>
    stop(runId: string): Promise<void>
    onEvent(cb: (runId: string, e: NormalizedEvent) => void): () => void
  }
  type RequestAnswer = { kind: 'approval'; decision: 'accept'|'acceptForSession'|'decline' } | { kind: 'question'; answers: Record<string, string> }
  ```
- Produces (shared/types.ts additions): `interface Run { id; stepId; goalId; provider: Provider; model; effort: string|null; permissionProfile: 'auto'|'full'; folder; nativeRef: string|null; origin: 'orbit'|'external'; status: RunStatus; error: string|null; startedAt; lastEventAt: string|null; endedAt: string|null; hasOutput: boolean; outputSeenAt: string|null; title: string }` (title = first 40 chars of the step instruction); `interface PendingRequest { id; runId; providerRequestId: string; kind: 'approval'|'question'; prompt: unknown; state: 'open'|'answered'|'expired' }`; move `Provider` and `RunStatus` into shared/types.ts.
- Produces (runs.ts): `createStepAndRun(db, {goalId, instruction, action, provider, model, effort, permissionProfile, folder}): Run`, `setNativeRef`, `appendEvent(db, runId, e): number` (seq), `setRunStatus`, `openPending`, `answerPending(db, id): boolean` (returns false if not `open`), `listForGoal(db, goalId)`.
- Produces (supervisor.ts): `class RunSupervisor { constructor(db, adapters: Record<Provider, ProviderAdapter>, broadcast: (goalId: string) => void); startRun(goalId, provider, instruction, opts?): Promise<Run>; continueRun(runId, text); answer(pendingId, answer); interrupt(runId) }`. Persists `native_ref` before the first send resolves; maps events to run status (`message final` + `turn.completed` sets `hasOutput`).
- Produces (models.ts): `MODEL_CATALOG`, `DEFAULT_MODEL: Record<Provider, {model; effort?}>`, `PICKER_ORDER`.

- [ ] **Step 1: Failing tests with FakeAdapter:** `startRun persists native_ref before first event`; `turn.completed with final message marks run idle with output`; `answer twice sends one adapter.answer call` (Review Focus 1); `continueRun on a running run calls send, not start` (Review Focus 3); `run.failed stores message and broadcasts`.
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Commit `feat: provider contract, run store and supervisor`.

### Task 6: Codex adapter

**Files:**
- Create: `src/main/providers/codex/binary.ts`, `rpc.ts`, `adapter.ts`, `protocol/` (output of `codex app-server generate-ts --out src/main/providers/codex/protocol` using the bundled binary; commit it), `tests/fixtures/codex/*.jsonl` (recorded sessions)
- Test: `tests/main/providers/codex.test.ts`, `tests/live/codex.live.test.ts`

**Interfaces:**
- Consumes: `ProviderAdapter`, `RunConfig`, `NormalizedEvent` (Task 5).
- Produces: `class CodexAdapter implements ProviderAdapter`, `class JsonRpcClient { request(method, params): Promise<unknown>; notify(method, params); onNotification(cb); onServerRequest(cb: (id, method, params) => void); respond(id, result) }`.

Mapping: one long-lived app-server child per Orbit process; `initialize` with `clientInfo {name:'orbit'}` then `initialized`. `start` = `thread/start {cwd, model, approvalPolicy, approvalsReviewer, sandbox}` + `turn/start`; `nativeRef` = thread id. `send` while a turn is active = `turn/steer`, else `turn/start`. `resume` = `thread/resume`. Server requests `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval` -> `request.opened kind approval`; `item/tool/requestUserInput` -> `kind question`; `providerRequestId` = JSON-RPC id as string. `item/completed` agentMessage -> `message`; `turn/completed` -> `turn.completed` (or `run.failed` with the turn error message). If the child exits, every active run gets `run.failed` with the last 20 stderr lines, and the client restarts lazily on next call.

- [ ] **Step 1:** Record fixtures by running the probe flows from `docs/feasibility.md` against the real app-server, saving raw stdout lines: a simple turn, an approval turn (`approvalPolicy: untrusted`), a failed turn (unsupported model through Homebrew codex).
- [ ] **Step 2: Failing tests (fixtures replayed through a fake stdio):** `maps agentMessage and turn/completed`; `approval server request becomes request.opened with string id`; `answer responds once with decision`; `send during active turn uses turn/steer`; `child exit fails active runs with stderr tail` (Review Focus 2); `missing binary path rejects start with message containing the path` (Review Focus 5).
- [ ] **Step 3:** Run, expect FAIL. **Step 4:** Implement. **Step 5:** Run, expect PASS.
- [ ] **Step 6: Live test** (`ORBIT_LIVE=1 pnpm test:live codex`): start a run in a temp folder with `gpt-6.1-terra`, profile `auto`, prompt "Reply with exactly: ORBIT-CODEX-OK"; assert final message text and that `thread/list` includes the thread. Expected: PASS.
- [ ] **Step 7:** Commit `feat: codex app-server adapter`.

### Task 7: Claude adapter

**Files:**
- Create: `src/main/providers/claude/binary.ts`, `stream.ts`, `adapter.ts`, `tests/fixtures/claude/*.jsonl`
- Test: `tests/main/providers/claude.test.ts`, `tests/live/claude.live.test.ts`

**Interfaces:**
- Consumes: Task 5 contract.
- Produces: `class ClaudeAdapter implements ProviderAdapter`, `buildClaudeArgs(cfg: RunConfig, opts: { resume: boolean }): string[]`.

Mapping: one `claude` child per live run, cwd = `cfg.folder`. Args: `-p --input-format stream-json --output-format stream-json --verbose --model <model> --permission-prompts host --permission-prompt-tool stdio --permission-mode <auto|bypassPermissions>` plus `--session-id <uuid>` on start or `--resume <nativeRef>` on resume; effort passed via `--effort <effort>` if present in `claude --help` (verify in Step 1; else omit and note). First write: `{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}`. User messages: `{"type":"user","message":{"role":"user","content":text}}`; messages sent mid-turn are written immediately (the CLI queues them). `control_request` with subtype `can_use_tool` -> `request.opened` (`kind: 'question'` when `tool_name === 'AskUserQuestion'`, else `approval`); answer writes `control_response` with `{"behavior":"allow","updatedInput":...}` or `{"behavior":"deny","message":"Declined in Orbit"}`; for questions, `updatedInput` = original input plus `answers`. `assistant` text blocks -> `message`; `result` -> `message final` + `turn.completed`, or `run.failed` when `is_error`. Child exit while a turn is open -> `run.failed` with stderr tail. Idle run processes are kept open; on app quit they are closed.

- [ ] **Step 1:** Run `claude --help` and record whether `--effort` exists; record fixtures from the feasibility probes: simple turn, allow, deny, and an AskUserQuestion turn under `--permission-mode default` ("Ask me one multiple-choice question using AskUserQuestion, then stop").
- [ ] **Step 2: Failing tests:** `buildClaudeArgs auto profile includes stdio prompt tool and session id`; `buildClaudeArgs full profile uses bypassPermissions`; `can_use_tool Write maps to approval`; `AskUserQuestion maps to question and answer includes answers`; `answer writes exactly one control_response per request_id`; `result maps to final message and turn.completed`; `exit mid-turn fails run with stderr tail`; `missing claude binary rejects with "claude not found"`; `not-logged-in stderr surfaces as "claude is not logged in"`.
- [ ] **Step 3:** Run, expect FAIL. **Step 4:** Implement. **Step 5:** Run, expect PASS.
- [ ] **Step 6: Live test** (`ORBIT_LIVE=1`): start with model `claude-haiku-5-5`, profile `auto`, two turns ("Remember PLUM. Reply OK." then "What word?"); assert second final message contains "PLUM" and the transcript file `~/.claude/projects/*/<nativeRef>.jsonl` exists. Expected: PASS.
- [ ] **Step 7:** Commit `feat: claude stream-json adapter`.

### Task 8: Needs-you: pending requests end to end

**Files:**
- Modify: `src/main/supervisor.ts`, `src/main/ipc.ts`, `src/preload/index.ts`
- Create: `src/renderer/goal/PendingCard.tsx`
- Test: `tests/main/pending.test.ts`, `tests/renderer/PendingCard.test.tsx`

**Interfaces:**
- Consumes: `RunSupervisor.answer`, `answerPending`, `deriveGoalStatus`.
- Produces: `window.orbit.pending.answer(pendingId, answer: RequestAnswer)`; `PendingCard` props `{ pending: PendingRequest; onAnswer(a: RequestAnswer): void }`.

- [ ] **Step 1: Failing tests:** `request.opened sets goal needs_you and broadcasts`; `redelivered request.opened with same providerRequestId does not create a second row`; `answer button disabled after first click and second IPC call returns {ok:false, reason:'already_answered'}`; `approval card shows the exact command or file path from prompt`; `question card renders each option and submits the chosen one`.
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement. **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Commit `feat: needs-you requests with single-answer guarantee`.

### Task 9: UI: tabs, board, goal view, composer

**Files:**
- Create: `src/renderer/state/useOrbit.ts`, `tabs/GoalTabs.tsx`, `board/Board.tsx`, `goal/GoalView.tsx`, `goal/RunLog.tsx`, `composer/Composer.tsx`, `composer/ModelPicker.tsx`, `fixtures/goals.fixture.ts`; modify `App.tsx`
- Test: `tests/renderer/GoalTabs.test.tsx`, `Board.test.tsx`, `Composer.test.tsx`

**Interfaces:**
- Consumes: `window.orbit.goals.*`, `window.orbit.runs.{start, continue, interrupt, listForGoal}` (add to ipc/preload here), `window.orbit.settings`, `deriveGoalStatus` output carried on `Goal.status/summary`.
- Produces: `GoalTabs` props `{ goals; selectedId; layout: 'top'|'left'; onSelect; onReorder; onClose; onCreate }`; `Board` props `{ goals; onOpen; onMarkDone; onReopen }`; `Composer` props `{ goal; lastRun: Run|null; onSend(provider, model, effort, text) }`.

Behavior: "New goal" opens a dialog (design-system Radix dialog) with title, icon (a fixed list of 24 lucide icons), and color (8 design-system token colors); editing icon and color later uses the same dialog from the tab's context menu. Layout (`top`/`left`), selected goal, and tab order persist in `settings` and survive restart. Board columns in the Global Constraints order; card shows icon, color, title, summary; clicking opens the existing tab (re-opens closed tab). Goal view: summary and pending cards at top, run log below (chronological messages and tool lines per run, newest run last, each run labeled with provider and model), composer anchored at bottom. Composer default button "Continue with <Claude|Codex>" targets the last run and calls `runs.continue`; switching provider starts a new run in the goal's most recent folder (home folder if none). ModelPicker follows `PICKER_ORDER`. Fixture data only when env `ORBIT_FIXTURES=1`, with a visible "Fixture data" label.

- [ ] **Step 1: Failing tests:** `new goal dialog creates goal with chosen icon and color`; `switching layout keeps selection and order`; `closing a tab removes it from the strip but card stays on board`; `board places goal in Needs you column when status needs_you`; `clicking a card selects its tab`; `composer defaults to last run's provider and calls continue`; `choosing the other provider starts a new run`; `send button disabled while a send is in flight` (no double launch).
- [ ] **Step 2:** Run, expect FAIL. **Step 3:** Implement with design-system components (`VerticalTabs`, `NavItem`, `Text`, `Badge`, `Tag`, `Textarea`, `Dropdown`, `Button`, `Icon`, `Stack`). **Step 4:** Run, expect PASS.
- [ ] **Step 5:** Run `pnpm dev`, screenshot top layout, left layout, board, and a goal with a live Codex run. Compare against `../section/apps/command-web` spacing and type.
- [ ] **Step 6:** Commit `feat: goal tabs, board, goal view and composer`.

### Task 10: Acceptance pass for plan 1

**Files:** `docs/superpowers/plans/2026-11-25-orbit-core-acceptance.md` (results with screenshots and log excerpts)

- [ ] **Step 1:** Create goal "Orbit smoke" with a custom icon and color; switch layouts; quit and relaunch. Expected: same identity, order, selection.
- [ ] **Step 2:** Start a Claude run (Opus 5.5) "Write notes.md with three bullet ideas for Orbit's name"; while running, board shows Working; on finish, Ready to review; open it, becomes Ready.
- [ ] **Step 3:** Continue with Codex (GPT-6.2 Sol) "Read notes.md and add a fourth bullet" in the same goal folder; verify the thread appears in ChatGPT's Codex sidebar.
- [ ] **Step 4:** Relaunch with `ORBIT_FORCE_PROMPTS=1`; start a Claude run that writes a file; the goal moves to Needs you with the file path shown; double-click Allow; verify exactly one `control_response` in the event log and the run completes. Repeat once with Codex and a shell command.
- [ ] **Step 5:** Kill the `codex app-server` child mid-turn; verify the run shows failed with stderr and the goal is not Done.
- [ ] **Step 6:** `pnpm test && pnpm typecheck && ORBIT_LIVE=1 pnpm test:live`; paste results into the acceptance doc. Commit `docs: plan 1 acceptance results`.
