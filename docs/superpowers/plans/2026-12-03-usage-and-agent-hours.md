# Provider usage, work schedule and agent hours Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show every visible provider's usage in the content area's bottom-right corner, an agents:you weekly hours ratio in the prompt bar, and add Providers and Schedule settings tabs (TOOL-28).

**Architecture:** Pure shared modules (schedule math, usage types) feed two main-process services (usage fetchers, agent-hours ledger) exposed through the bridge and pushed with change events; the renderer adds a corner widget, a ratio chip and two Settings tabs. Hidden providers are applied once in a shared helper both sides use.

**Tech Stack:** Electron, TypeScript, React, node:sqlite, vitest, `@orbit/design-system`.

**Spec:** `docs/superpowers/specs/2026-12-03-usage-and-agent-hours-design.md`

## Global Constraints

- Usage comes only from each CLI: `claude -p /usage --output-format stream-json --verbose --no-session-persistence --setting-sources ""` (scratch folder, stdin `/dev/null`, `claudeChildEnv`), Codex app-server `account/rateLimits/read` + `account/rateLimits/updated`, `agy usage --json` (scratch folder). No HTTP, no OAuth, no keychain.
- Percent shown is always percent **used** (Gemini: `round((1 - remaining_fraction) * 100)`).
- Refresh: startup, every 5 min, 30 s debounced after a turn ends; Codex notifications apply live. Hidden or not-installed providers are never fetched. At most one in-flight fetch per provider.
- Severity: `warning` at >= 75% used, `critical` at >= 90%.
- Schedule default: `{ days: [1,2,3,4,5], start: "09:00", end: "17:00", timeZone: <system> }`, setting key `schedule`. Hidden set key `providers.hidden` (JSON `Provider[]`). Settings values are strings: JSON-encode.
- Week start: default agent's weekly window `resetsAt - 7d`; else Monday 00:00 in the schedule timezone.
- No em dashes in code comments or copy. Repo comment style: full sentences describing behavior.
- `pnpm typecheck && pnpm test` green after every task. Never run Orbit on the real data root (`ORBIT_HOME=$(mktemp -d)` or the fixture preview).

## Review Focus

1. A Claude account whose `/usage` returns `limits: []` and only `extra_usage` (Chad's): headline is "Monthly credits" at `utilization`%, not an error. Pinned in Task 2.
2. A CLI that is missing, signed out, times out (> 30 s) or prints non-JSON: `state: 'error'` with a one-sentence reason, other providers unaffected. Pinned in Task 3.
3. A week where the schedule crosses DST or the user's timezone differs from the system's: human hours count local wall-clock minutes. Pinned in Task 1.
4. An outside session later taken over by Orbit: its turns are counted once (transcript before `external.driven`, events after). Pinned in Task 4.
5. Monday morning before work (zero human hours elapsed): ratio shows `n/a`, agent hours still show, no division by zero. Pinned in Task 1 and Task 7.

## Execution

Subagents work directly in this worktree on file-disjoint sets and never commit (the orchestrator commits per wave).
Shared wiring files (`src/shared/types.ts` bridge and `ChangeEvent`, `src/main/ipc.ts`, `src/preload/index.ts`,
`src/main/app.ts`, `src/renderer/fixtures/goals.fixture.ts`) are edited only by the orchestrator, after Wave B.

- Wave A (parallel): Tasks 1, 2, 5.
- Wave B (parallel): Task 3 (services, fetchers, Codex `readRateLimits`) and Task 4 (ledger, history `startedAt`; `createHours` takes `schedule()` and `weeklyResetsAt()` as deps). Then the orchestrator wires both into the bridge.
- Wave C (parallel): Tasks 6, 7. Then Task 8.

---

### Task 1: Schedule and week math (shared, pure)

**Files:**
- Create: `src/shared/schedule.ts`
- Test: `tests/shared/schedule.test.ts`

**Interfaces:**
- Produces:
  - `interface WorkSchedule { days: number[]; start: string; end: string; timeZone: string }`
  - `SCHEDULE_KEY = 'schedule'`, `defaultSchedule(timeZone?: string): WorkSchedule`, `parseSchedule(raw: string | null, systemTz: string): WorkSchedule` (invalid JSON or fields fall back to the default)
  - `weekStart(now: number, schedule: WorkSchedule, weeklyResetsAt: number | null): number` (epoch ms; with a reset time: the latest `resetsAt - k*7d` that is <= now; else Monday 00:00 in `schedule.timeZone`)
  - `scheduledMs(schedule: WorkSchedule, from: number, to: number): number`
  - `interface WeekHours { weekStart: number; agentMs: number; humanMs: number; ratio: number | null }` and `weekHours(agentMs, humanMs, weekStart): WeekHours` (ratio null when humanMs is 0)
  - `formatHours(ms: number): string` ("61h", "45m" under an hour)

- [ ] **Step 1: Write failing tests**: default is Mon to Fri 09:00 to 17:00; `scheduledMs` for a full Mon to Fri week in `America/Los_Angeles` is 40h; from Wednesday 12:00 to Wednesday 15:00 is 3h; a range spanning the DST change (2026-03-08, LA) still counts 8h per workday; `timeZone: 'Asia/Tokyo'` with `from/to` given in UTC counts Tokyo wall-clock hours; `weekStart` with `weeklyResetsAt` = Tue 2026-12-08T16:00Z and now 2026-12-03T17:00Z returns 2026-12-01T16:00Z; without it returns Monday 2026-11-30 00:00 LA; `weekHours(10h, 0, ws).ratio === null`; `parseSchedule('{bad')` returns the default.
- [ ] **Step 2: Run `pnpm vitest run tests/shared/schedule.test.ts`**, expect FAIL (module missing).
- [ ] **Step 3: Implement** with `Intl.DateTimeFormat` parts to find local dates and offsets per day (no date library); iterate local days between `from` and `to`, intersect each scheduled day's `[start, end)` with the range.
- [ ] **Step 4: Run the test**, expect PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(schedule): work schedule and week math (TOOL-28)`.

### Task 2: Usage types and parsers

**Files:**
- Create: `src/shared/usage.ts`, `src/main/usage/parse.ts`, `tests/fixtures/usage/claude-credits.jsonl`, `tests/fixtures/usage/claude-limits.jsonl`, `tests/fixtures/usage/codex.json`, `tests/fixtures/usage/agy.json`
- Test: `tests/main/usage/parse.test.ts`

**Interfaces:**
- Produces (`src/shared/usage.ts`):
  - `type UsageKind = 'session' | 'weekly' | 'monthly' | 'other'`
  - `interface UsageWindow { label: string; kind: UsageKind; percentUsed: number; resetsAt: string | null }`
  - `type UsageSeverity = 'normal' | 'warning' | 'critical'`, `severityOf(percentUsed: number): UsageSeverity`
  - `interface ProviderUsage { provider: Provider; state: 'ok' | 'unavailable' | 'error'; reason?: string; headline: UsageWindow | null; windows: UsageWindow[]; checkedAt: string }`
  - `type UsageSnapshot = Partial<Record<Provider, ProviderUsage>>`
  - `weeklyResetsAt(usage: ProviderUsage | undefined): number | null` (the `weekly` window's reset, epoch ms)
- Produces (`src/main/usage/parse.ts`), each returning `Omit<ProviderUsage, 'provider' | 'checkedAt'>`:
  - `parseClaudeUsage(stdout: string)`: last `type: 'assistant'` line with `usage_report`; `limits[]` map `kind` session to `session`, `weekly_all`/`weekly_scoped` to `weekly` (label from `scope.model.display_name` when scoped, else "Weekly"), `percent` to `percentUsed`; `extra_usage` with `is_enabled` and `utilization != null` adds `{ label: 'Monthly credits', kind: 'monthly' }`; `rate_limits === null` gives `unavailable` "Claude reports no plan limits for this sign-in."; no usage_report line gives `error`.
  - `parseCodexRateLimits(res: GetAccountRateLimitsResponse | { rateLimits: RateLimitSnapshot })`: `primary` and `secondary` windows; kind by `windowDurationMins` (300 session, 10080 weekly, else other); `resetsAt` epoch s to ISO.
  - `parseAgyUsage(stdout: string)`: `command.data.groups[].buckets[]`, `window === 'weekly'` to `weekly`, label `${group.name} weekly`.
  - `pickHeadline(windows: UsageWindow[]): UsageWindow | null`: first `weekly` (highest percent if several), else `monthly`, else `session`, else null.

- [ ] **Step 1: Capture fixtures** from the real calls (Global Constraints commands, in a `mktemp -d` folder; Codex shape built from the protocol types with realistic values). `claude-limits.jsonl` is hand-written with `session` 12% and `weekly_all` 42% rows.
- [ ] **Step 2: Write failing tests**: credits fixture gives headline `{ label: 'Monthly credits', kind: 'monthly', percentUsed: 25 }`; limits fixture gives headline weekly 42; agy fixture gives headline weekly 40 (from 0.6) with reset `2026-12-09T16:00:00Z`; codex primary 300 min and secondary 10080 min map to session and weekly; garbage input gives `state: 'error'`; `severityOf(74) === 'normal'`, `severityOf(75) === 'warning'`, `severityOf(90) === 'critical'`.
- [ ] **Step 3: Run**, expect FAIL. **Step 4: Implement.** **Step 5: Run**, expect PASS; typecheck.
- [ ] **Step 6: Commit** `feat(usage): parse each CLI's usage report (TOOL-28)`.

### Task 3: Usage service, bridge and Codex rate limits

**Files:**
- Create: `src/main/usage/service.ts`, `src/main/usage/fetch.ts`
- Modify: `src/main/providers/codex/adapter.ts` (public `readRateLimits()`, `account/rateLimits/updated` case), `src/shared/types.ts` (`ChangeEvent` `{ kind: 'usage' }`; `OrbitBridge.usage`), `src/main/ipc.ts`, `src/preload/index.ts`, `src/main/app.ts` (construct, start, stop on quit), `src/renderer/fixtures/goals.fixture.ts` (fake `usage`, seed field `usage`)
- Test: `tests/main/usage/service.test.ts`

**Interfaces:**
- Consumes: Task 2 parsers and types; `readHidden` from Task 5 is NOT required: the service takes `visible(): Provider[]`.
- Produces:
  - `fetch.ts`: `fetchClaudeUsage(run?: Runner)`, `fetchAgyUsage(run?: Runner)` where `type Runner = (bin: string, args: string[], opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<string>`; 30 s timeout; scratch folder via `scratchFolder()` (housekeeping/types.ts) removed afterwards.
  - `CodexAdapter.readRateLimits(): Promise<GetAccountRateLimitsResponse>` and an `onRateLimits(listener)` hook fed by the notification (merge sparse updates into the last read).
  - `createUsageService(deps: { visible(): Provider[]; fetchers: Record<Provider, () => Promise<Omit<ProviderUsage,'provider'|'checkedAt'>>>; onChange(): void; now?: () => number }): { snapshot(): UsageSnapshot; refresh(providers?: Provider[]): Promise<UsageSnapshot>; turnEnded(): void; start(): void; stop(): void }`
  - Bridge: `usage: { get(): Promise<UsageSnapshot> }`, IPC `orbit:usage:get`; broadcast `{ kind: 'usage' }` on every snapshot change. Refreshing stays inside main (start, interval, turns, visibility, Check again).
- Wire `turnEnded()` to the supervisor's existing turn-ended hook (supervisor.ts:98 comment, the `announce` path).

- [ ] **Step 1: Failing tests** (fake fetchers, fake timers): `refresh()` skips providers not in `visible()`; a rejecting fetcher yields `state: 'error'` with its message and leaves others `ok`; two `refresh()` calls while one is in flight call the fetcher once; `turnEnded()` refreshes after 30 s, coalescing three calls into one; the 5-minute interval refreshes; `onChange` fires once per changed snapshot. Runner-level tests: `fetchClaudeUsage` passes `--no-session-persistence` and `--setting-sources ""` and the timeout; a runner throwing ENOENT gives `error` "Claude Code is not installed or not on PATH.".
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement**, then wire IPC, preload, app, fixture bridge. **Step 4: Run** tests + typecheck, expect PASS.
- [ ] **Step 5: Live check** in a temp folder: a small `scripts/usage-probe.mjs`-style one-off is NOT added; instead run `ORBIT_HOME=$(mktemp -d) pnpm dev`, open devtools, `await orbit.usage.get()` once the first reads land; expect a reading for each installed provider (Claude's windows or monthly credits, Gemini's weekly bucket, Codex's windows). Confirm `ls ~/.claude/projects | grep <scratch>` shows no `.jsonl`. Run `pnpm codex:tidy` after.
- [ ] **Step 6: Commit** `feat(usage): fetch and push provider usage (TOOL-28)`.

### Task 4: Agent hours ledger

**Files:**
- Create: `src/main/store/agentTurns.ts`, `src/main/hours.ts`
- Modify: `src/main/providers/types.ts` (`ProviderHistoryTurn.startedAt: string | null`), `src/main/providers/claude/history.ts` (`startTurn` records `startedAt`), `src/main/providers/codex/adapter.ts` (`historyTurn` keeps `startedAt`), `src/main/store/schema.sql` (+`agent_turns`), `src/shared/types.ts` (`OrbitBridge.hours`), `src/main/ipc.ts`, `src/preload/index.ts`, `src/main/app.ts`, fixture bridge
- Test: `tests/main/store/agentTurns.test.ts`, `tests/main/hours.test.ts`

**Interfaces:**
- Consumes: Task 1 `weekStart`, `scheduledMs`, `parseSchedule`, `weekHours`; Task 2 `weeklyResetsAt`; Task 3 `UsageService.snapshot()`; `readPreferredAgent` (agents.ts).
- Produces:
  - Table `agent_turns(provider TEXT, native_ref TEXT, started_at INTEGER, ended_at INTEGER, PRIMARY KEY(provider, native_ref, started_at))`.
  - `upsertOutsideTurns(db, provider, nativeRef, turns: { startedAt: number; endedAt: number | null }[]): void`
  - `drivenTurnMs(db, from: number, to: number, now: number): number`: each run's `turn.started` ends at the first later `turn.completed`, `run.failed` or `turn.started` of the same run; with none, at `now` if the run is active, else at the run's last event `at`; durations clipped to `[from, to]`.
  - `outsideTurnMs(db, from, to, now): number`: `agent_turns` rows, excluding sessions whose run has `origin='orbit'` and turns starting at or after that session's first `external.driven` event; open turns end at `now`; clipped.
  - `scanOutsideTurns(deps: { db; readHistory(provider, nativeRef): Promise<ProviderHistoryTurn[]>; now?; log? }): Promise<void>`: sessions active within the 8-day horizon whose activity is past their read mark (`agent_turn_reads`); Claude and Codex only. (Revised after review: the original `hours.scannedAt` window skipped late-recorded sessions.)
  - `createHours(deps): { get(): Promise<WeekHours> }` runs the scan then sums. Bridge `hours: { get(): Promise<WeekHours> }`, IPC `orbit:hours:get`.

- [ ] **Step 1: Failing tests**: history `startedAt` from a Claude fixture (`tests/fixtures/claude/two-turns.jsonl`) equals the prompt line's timestamp; `drivenTurnMs` for started 10:00 / completed 10:30 / started 11:00 / failed 11:10 is 40 min; an open turn on an active run counts to `now`; a turn spanning `from` is clipped; two runs overlapping 10:00 to 11:00 sum to 2h; outside session with turns at 09:00 to 09:20 and 12:00 to 12:30 and `external.driven` at 11:00 counts 20 min from the ledger (the 12:00 turn is the events' to count); sessions with `origin='orbit'` contribute 0; `get()` with zero elapsed schedule returns `ratio: null`.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run** + typecheck, PASS.
- [ ] **Step 5: Real-data sanity** (read-only): copy the real `orbit.db` to a temp folder, run `drivenTurnMs` for 2026-12-02 local; expect about 33.2h (matches the recon query).
- [ ] **Step 6: Commit** `feat(hours): count agent hours this week (TOOL-28)`.

### Task 5: Hidden providers

**Files:**
- Modify: `src/shared/agents.ts` (+`HIDDEN_KEY = 'providers.hidden'`, `parseHidden(raw: string | null): Provider[]`, `withHidden(detected: DetectedAgents | null, hidden: Provider[]): DetectedAgents | null` mapping hidden to `'missing'`), `src/main/agents.ts` (`readSetupState`, `readPreferredAgent`, `applyAutoPick` read the hidden set), `src/renderer/state/useAgents.ts` (expose `detected` already filtered plus `raw` unfiltered and `hidden`), `src/renderer/board/HostFilter.tsx` (omit hidden)
- Test: `tests/shared/agents.test.ts` (extend or create), `tests/main/agents.test.ts` (extend)

**Interfaces:**
- Produces: `withHidden`, `parseHidden`, `HIDDEN_KEY`; `useAgents()` returns `{ ..., raw: DetectedAgents | null, hidden: Provider[] }`; usage service `visible()` = installed in `withHidden(raw, hidden)`.

- [ ] **Step 1: Failing tests**: `withHidden({claude:'installed',codex:'installed',gemini:'installed'}, ['codex']).codex === 'missing'`; preferred agent stored as codex while codex is hidden resolves to another installed agent; `applyAutoPick` with two installed and one hidden auto-picks the remaining one; `parseHidden('nope')` is `[]` and drops unknown providers.
- [ ] **Step 2 to 4:** run FAIL, implement, run PASS + typecheck. Renderer tests touching pickers stay green.
- [ ] **Step 5: Commit** `feat(providers): hide a provider everywhere (TOOL-28)`.

### Task 6: Settings tabs (Providers, Schedule)

**Files:**
- Create: `src/renderer/ProvidersSettings.tsx`, `src/renderer/ScheduleSettings.tsx`
- Modify: `src/renderer/SettingsPage.tsx` (`SECTIONS`: insert `{ value: 'providers', label: 'Providers' }` after General and `{ value: 'schedule', label: 'Schedule' }` after it; `sectionBody` cases; doc comment)
- Test: `tests/renderer/ProvidersSettings.test.tsx`, `tests/renderer/ScheduleSettings.test.tsx`

**Interfaces:**
- Consumes: `useAgents()` (Task 5), `usage` and `hours` bridges (Tasks 3, 4), `HostMark` (board/brands.tsx), `useSettingsChoice` (state/useSettingsChoice.ts), schedule helpers (Task 1).
- Produces: Providers rows: mark, name, `Installed` / `Not found` / `Checking`, a `Switch` labeled "Show {name}", the usage windows (label, percent used, resets) or the reason; "Check again" calls detect(true), and main reads usage again after it. Schedule: day toggle chips Sun to Sat, start and end time inputs, timezone select (`Intl.supportedValuesOf('timeZone')`, default system), and a line `This week: Agents 61h · You 24h · 2.5x`.

- [ ] **Step 1: Failing tests**: toggling "Show Codex" off writes `providers.hidden = ["codex"]`; a provider with `state: 'unavailable'` shows its reason; Schedule saving Tue..Thu 10:00 to 16:00 writes the JSON; end before start shows an inline error and does not save.
- [ ] **Step 2 to 4:** FAIL, implement with design-system components only (frontend-design skill for the layout; reuse Settings.module.css `group`/`row`), PASS + typecheck.
- [ ] **Step 5: Screenshot** both tabs via the fixture preview (memory: renderer-fixture-preview) in light and dark; compare spacing with the General tab.
- [ ] **Step 6: Commit** `feat(settings): Providers and Schedule tabs (TOOL-28)`.

### Task 7: Usage corner and ratio chip

**Files:**
- Create: `src/renderer/usage/UsageCorner.tsx`, `src/renderer/usage/UsageCorner.module.css`, `src/renderer/usage/useUsage.ts`, `src/renderer/usage/useWeekHours.ts`, `src/renderer/usage/RatioChip.tsx`
- Modify: `src/renderer/App.tsx` (mount `UsageCorner` after `.content` inside `<main className={styles.area}>`, only when the view is ready and `!covered`), `src/renderer/composer/SessionComposer.tsx` (`RatioChip` at the end of `.pickers`, both modes)
- Test: `tests/renderer/UsageCorner.test.tsx`, `tests/renderer/RatioChip.test.tsx`

**Interfaces:**
- Consumes: `usage.get` + `{kind:'usage'}` events, `hours.get` (re-read every 60 s and on `usage` / `settings:schedule` / `sessions` changes), `useAgents().hidden`, `HostMark`, `HoverTooltip`, `severityOf`, `formatHours`.
- Produces: corner items `[mark] 42%` per visible provider with `aria-label="Claude: 42% of weekly limit used"`; tooltip lists every window with reset (local time, "Tue 4:00 PM") or the reason; severity colors from design tokens only. Chip text `2.5x` (or `n/a`), tooltip `Agents 61h · You 24h this week, since Tue 4:00 PM`.

- [ ] **Step 1: Failing tests**: three providers render three items in `PROVIDERS` order; a hidden provider renders none; `state: 'error'` renders the mark with `!` and the reason in the tooltip; the corner is absent while Settings is open; RatioChip shows `n/a` when `ratio` is null and `2.5x` for 2.54.
- [ ] **Step 2 to 4:** FAIL, implement (frontend-design skill), PASS + typecheck.
- [ ] **Step 5: Screenshots** via fixture preview at 1440 and 1000 px wide on the board, thread and For You views: the corner never overlaps the composer dock; at narrow widths it moves above the dock line or condenses to marks only.
- [ ] **Step 6: Commit** `feat(usage): usage corner and hours ratio (TOOL-28)`.

### Task 8: Whole-feature verification

- [ ] `pnpm typecheck && pnpm test` green in the worktree.
- [ ] `ORBIT_HOME=$(mktemp -d) pnpm dev`: corner shows real usage, Providers tab shows real detection, hiding Gemini removes it from the corner and the model picker, Schedule edits move the ratio. Screenshot each.
- [ ] `pnpm codex:tidy`.
