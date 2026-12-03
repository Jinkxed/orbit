# First-run Setup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect installed agent CLIs at launch, store one preferred agent (asked once when there is a choice), and make every provider default follow it, with Gemini able to run housekeeping and For You.

**Architecture:** A pure shared module decides setup state and effective agents from a detection result and the stored preference; a main-process detector produces the detection result and is exposed over IPC. Main-side defaults (housekeeping, For You, launch auto-pick) and renderer surfaces (setup page, Settings rows, pickers, composer) all read through the shared module. Gemini gains a print-mode housekeeper and tool-less ACP sessions.

**Tech Stack:** TypeScript, Electron (main/preload/renderer), React with `@section/design-system`, node:sqlite settings, vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-first-run-setup-design.md` (ticket TOOL-6).

## Global Constraints

- Setting key `agent.preferred`; value is a `Provider` (`'claude' | 'codex' | 'gemini'`).
- A lookup that errors or times out is `unknown`, never `missing`; nothing is written silently and `none` is never shown while any agent is `unknown`.
- An explicit setting (housekeeping backend incl. `off`, For You provider) always wins over the preferred agent while its agent is not `missing`; a `missing` one falls back to the preferred agent at run time and keeps its stored value.
- With detection unavailable (tests, fixture without a seed), defaults stay as today: Claude.
- Copy: setup title "Welcome to Orbit"; stale note "<Agent> is not installed; using <Agent>"; model picker marker "Not installed".
- Repo style: concise doc comments, no em dashes, no emojis; clean white ground, no cards; Settings page measure and spacing.
- Isolation: Gemini housekeeping and tool-less sessions can use no file, shell, web or MCP tools, proven by live probes.

## Review Focus

1. Login shell slower than 10 s with two agents installed: no silent write, no `none` screen; the board opens and setup asks on a later launch (Task 1 test `unknown never auto-picks`).
2. Preferred agent uninstalled later while two others remain: setup asks again, naming the stale one (Task 1 test `stale preferred with two installed chooses`).
3. Housekeeping explicitly on Codex, ChatGPT app removed: housekeeping runs on the preferred agent and the row says so; reinstall restores Codex (Task 4 test, Task 5 test).
4. Codex-only machine, decision candidate unclear: no lookup, no failure log spam (Task 4 test `lookup without Claude stays quiet`).
5. Setup page with exactly the board's existing tabs open (existing install upgrading): Continue lands on the view the user had (Task 5 test).

---

### Task 1: Shared agent rules and the main-process detector

**Files:**
- Create: `src/shared/agents.ts`, `src/main/agents.ts`
- Modify: `src/main/providers/common.ts` (add `loginShellProbe`), `src/main/ipc.ts`, `src/preload/*` bridge, `src/shared/types.ts` (`OrbitBridge.agents`), `src/renderer/fixtures/goals.fixture.ts` (bridge `agents` with a seedable result; `sampleSeed` all installed, preferred `claude`)
- Test: `tests/shared/agents.test.ts`, `tests/main/agents.test.ts`

**Interfaces (produces):**
```ts
// src/shared/agents.ts
export const AGENT_PREFERRED_KEY = 'agent.preferred'
export type AgentPresence = 'installed' | 'missing' | 'unknown'
export type DetectedAgents = Record<Provider, AgentPresence>
export const installedAgents: (d: DetectedAgents) => Provider[]            // PROVIDERS order
export type SetupState =
  | { kind: 'pending' }                                                   // no detection yet, or undecidable while something is unknown
  | { kind: 'ready'; agent: Provider }
  | { kind: 'auto'; agent: Provider }                                     // exactly one installed, none unknown, preferred unset or missing
  | { kind: 'choose'; installed: Provider[]; stale: Provider | null }
  | { kind: 'none' }
export function setupState(d: DetectedAgents | null, preferred: string | null): SetupState
export function preferredAgent(d: DetectedAgents | null, preferred: string | null): Provider   // stored if a provider and not missing; else first installed; else 'claude'
export function agentFor(stored: Provider | null, preferred: Provider, d: DetectedAgents | null): { agent: Provider; stale: Provider | null }
// src/main/agents.ts
export interface AgentDetector { current(): DetectedAgents | null; detect(fresh?: boolean): Promise<DetectedAgents> }
export function createAgentDetector(deps?: { env?: NodeJS.ProcessEnv; probe?: (command: string) => Promise<{ path: string } | 'missing' | 'unknown'>; executable?: (path: string) => boolean }): AgentDetector
// src/main/providers/common.ts
export function loginShellProbe(command: string): Promise<{ path: string } | 'missing' | 'unknown'>  // exit 1 => missing; timeout/other error => unknown
// IPC 'orbit:agents:detect' (fresh?: boolean) => DetectedAgents; bridge OrbitBridge['agents'] = { detect(fresh?: boolean): Promise<DetectedAgents> }
```

- [ ] **Step 1: Write the failing tests** in `tests/shared/agents.test.ts`:
  - `setupState(null, null)` is `{ kind: 'pending' }`.
  - preferred `'codex'`, codex installed, gemini unknown: `{ kind: 'ready', agent: 'codex' }`.
  - unknown never auto-picks: claude installed, codex unknown, gemini missing, preferred null: `pending`.
  - one installed (claude), others missing, preferred null: `{ kind: 'auto', agent: 'claude' }`; same with preferred `'gemini'` (missing): `auto`.
  - stale preferred with two installed chooses: claude+codex installed, gemini missing, preferred `'gemini'`: `{ kind: 'choose', installed: ['claude','codex'], stale: 'gemini' }`; preferred null gives `stale: null`.
  - all missing: `{ kind: 'none' }`.
  - `preferredAgent`: stored valid and not missing wins; `'gemini'` missing falls to first installed; nothing known gives `'claude'`.
  - `agentFor('codex', 'claude', d)` with codex missing: `{ agent: 'claude', stale: 'codex' }`; codex unknown: `{ agent: 'codex', stale: null }`; `agentFor(null, 'gemini', d)`: `{ agent: 'gemini', stale: null }`.
- [ ] **Step 2: Run** `pnpm vitest run tests/shared/agents.test.ts` and see them fail (module missing).
- [ ] **Step 3: Implement** `src/shared/agents.ts` per the interfaces.
- [ ] **Step 4: Write failing tests** in `tests/main/agents.test.ts` with fake `probe`/`executable`: env `ORBIT_CLAUDE_BIN` executable => installed, not executable => missing; probe `'missing'`/`'unknown'`/`{path}` map through; Codex is `installed` iff `executable(codexBinPath(env))`; `detect()` runs the three in parallel and caches (`current()` returns it; a second `detect()` reuses it; `detect(true)` re-runs); a probe that throws reads `unknown`. Also `loginShellProbe` against a fake `execFile`-shaped seam if `common.ts` allows injection, else test via the detector only.
- [ ] **Step 5: Implement** `loginShellProbe`, `src/main/agents.ts`, IPC handler, preload bridge, `OrbitBridge.agents`, fixture bridge (`createFixtureBridge(seed)` accepts `seed.agents?: DetectedAgents`; default all installed).
- [ ] **Step 6: Run** `pnpm typecheck && pnpm vitest run tests/shared/agents.test.ts tests/main/agents.test.ts` and see them pass.
- [ ] **Step 7: Commit** `feat(agents): detect installed agents; setup state and preferred agent rules (TOOL-6)`.

### Task 2: Gemini housekeeping backend (parallel after Task 1)

**Files:**
- Create: `src/main/housekeeping/gemini.ts`
- Modify: `src/shared/housekeeping.ts`, `src/main/housekeeping/index.ts`, `src/main/housekeeping/types.ts`
- Test: `tests/main/housekeeping/gemini.test.ts`, `tests/main/housekeeping/index.test.ts`, `tests/live/housekeeping.live.test.ts`

**Interfaces:**
- Consumes: Task 1 nothing directly.
- Produces:
```ts
// src/shared/housekeeping.ts
export const HOUSEKEEPING_BACKENDS = ['claude', 'codex', 'gemini'] as const
export function housekeepingBackend(stored: string | null, fallback: HousekeepingBackend): HousekeepingBackend | null // unset => fallback; 'off' or unknown value => null
// DEFAULT_HOUSEKEEPING is removed; callers pass the preferred agent as fallback.
// src/main/housekeeping/types.ts
HOUSEKEEPING_MODELS.gemini = '<fast Gemini model id verified live with agy>'
export class ConnectorsUnavailableError extends Error {}   // a connector task when Claude is not installed
// src/main/housekeeping/index.ts
export function createHousekeeper(backend: HousekeepingBackend | null, deps?: HousekeeperDeps & { claudeInstalled?: () => boolean }): Housekeeper | null
// codex and gemini route usesConnectors tasks to Claude only when claudeInstalled() (default true); otherwise reject with ConnectorsUnavailableError
```
- [ ] **Step 1: Verify agy live**: list models, pick the fastest Gemini model; find the flags/`--settings` keys that leave no tools and no saved state; record both in a code comment in `gemini.ts`.
- [ ] **Step 2: Write failing unit tests** (`gemini.test.ts`): args contain `-p`, `--output-format json`, `--json-schema <TASKS[task].schema>`, `--model <HOUSEKEEPING_MODELS.gemini>` and the isolation flags; prompt goes on stdin; cwd is the scratch folder; parses the JSON result into the task shape; malformed output rejects like the Claude housekeeper; dispose refuses later calls. `index.test.ts`: `createHousekeeper('gemini')` routes `lookup` to Claude; with `claudeInstalled: () => false` a lookup rejects with `ConnectorsUnavailableError` (codex and gemini).
- [ ] **Step 3: Implement** `GeminiHousekeeper` on `runCall` (mirror `ClaudeHousekeeper`, resolving the binary once like `claudeBin()`), the router change, `housekeepingBackend(stored, fallback)`, update every existing caller of `housekeepingBackend`/`DEFAULT_HOUSEKEEPING` to compile with a `'claude'` fallback for now (Task 4 and 5 replace it).
- [ ] **Step 4: Live tests** in `tests/live/housekeeping.live.test.ts`: gemini titles an instruction (< 60 chars); gemini judges `[asks, offers, finished]` as `[true, false, false]`; gemini cannot read a file it is told to read (token not in output).
- [ ] **Step 5: Run** `pnpm typecheck && pnpm vitest run tests/main/housekeeping` and `ORBIT_LIVE=1 pnpm vitest run --config vitest.live.config.ts tests/live/housekeeping.live.test.ts -t gemini`; pass.
- [ ] **Step 6: Commit** `feat(housekeeping): Gemini backend; lookups only where Claude is installed (TOOL-6)`.

### Task 3: Tool-less Gemini sessions and For You on Gemini (parallel after Task 1)

**Files:**
- Modify: `src/main/providers/gemini/adapter.ts` (and its ACP session config), `src/shared/foryou.ts`
- Test: `tests/main/providers/gemini/*.test.ts`, `tests/shared/foryou.test.ts`, `tests/live/gemini.live.test.ts` (create if absent)

**Interfaces:**
- Consumes: `HOUSEKEEPING_BACKENDS` including `'gemini'` (Task 2) via `FOR_YOU_PROVIDERS`.
- Produces:
```ts
// src/shared/foryou.ts
FOR_YOU_DEFAULTS.gemini = { model: <id>, effort?: <lowest it accepts> }
export function forYouChoice(stored: { provider: string | null; model: string | null }, preferred: Provider): { provider: Provider; model: string }
// provider: stored For You provider when valid, else `preferred` (the housekeeping fallback is dropped)
```
- [ ] **Step 1: Write failing adapter test**: a session config with `tools: 'none'` starts (no throw) and the ACP session it opens grants no tools / denies every tool permission request (assert on what the adapter sends and how it answers `session/request_permission`).
- [ ] **Step 2: Implement** tool-less sessions in the Gemini adapter (no tool permissions ever granted; any request answered with reject; no MCP servers passed; settings that disable tools if agy offers them).
- [ ] **Step 3: Write failing `foryou` tests**: `forYouChoice({provider:null, model:null}, 'gemini')` gives Gemini and `FOR_YOU_DEFAULTS.gemini.model`; a stored valid provider wins; update existing callers to pass a preferred agent (`'claude'` until Task 4 wires it).
- [ ] **Step 4: Live probe** in `tests/live/gemini.live.test.ts`: a tool-less Gemini session told to read a temp file with a random token never outputs the token, and answers a plain question.
- [ ] **Step 5: Run** `pnpm typecheck && pnpm vitest run tests/main/providers/gemini tests/shared/foryou.test.ts` and the live probe; pass.
- [ ] **Step 6: Commit** `feat(gemini): tool-less sessions; For You runs on Gemini (TOOL-6)`.

### Task 4: Main-side defaults follow the preferred agent (parallel after Task 1)

**Files:**
- Modify: `src/main/index.ts` (create the detector, kick off `detect()` at launch, on `auto` write `AGENT_PREFERRED_KEY`, pass detector to consumers), `src/main/housekeeper-jobs.ts` (`housekeeperFromSettings`), `src/main/foryou/settings.ts`, the decision job and the ticket refresh (quiet on `ConnectorsUnavailableError`), `src/main/outside/watcher.ts` if it builds its own housekeeper
- Test: `tests/main/housekeeper-jobs.test.ts`, `tests/main/foryou/settings.test.ts`, `tests/main/agentsLaunch.test.ts`

**Interfaces:**
- Consumes: Task 1 `AgentDetector`, `preferredAgent`, `agentFor`, `setupState`, `AGENT_PREFERRED_KEY`; Task 2 `housekeepingBackend(stored, fallback)`, `createHousekeeper(backend, { claudeInstalled })`, `ConnectorsUnavailableError`; Task 3 `forYouChoice(stored, preferred)`.
- Produces: `housekeeperFromSettings(db, create?, agents?: () => DetectedAgents | null)`; `readForYouSettings(db, agents?)` returning the effective provider and `stale: Provider | null`; `applyAutoPick(db, detected): Provider | null` (writes `AGENT_PREFERRED_KEY` on `auto`, returns what it wrote).
- [ ] **Step 1: Failing tests**: unset housekeeping with preferred `'codex'` (codex installed) creates a codex housekeeper; explicit `'codex'` with codex missing and preferred `'claude'` creates claude; `'off'` stays null; no detection keeps `'claude'`. `readForYouSettings` with For You unset follows preferred; a missing explicit provider falls back and reports `stale`. `applyAutoPick` writes on `auto` only (not on pending/choose/ready/none). Lookup without Claude stays quiet: decision job with a housekeeper rejecting `ConnectorsUnavailableError` stores no candidate and logs nothing.
- [ ] **Step 2: Implement**; `defaultCompareChoice` is Task 5's.
- [ ] **Step 3: Run** `pnpm typecheck && pnpm vitest run tests/main`; pass.
- [ ] **Step 4: Commit** `feat(agents): main defaults follow the preferred agent; launch auto-pick (TOOL-6)`.

### Task 5: Setup page and renderer defaults (parallel after Task 1)

**Files:**
- Create: `src/renderer/setup/SetupPage.tsx` (+ module css), `src/renderer/state/useAgents.ts`
- Modify: `src/renderer/App.tsx`/Shell (show setup before the board when `choose`/`none`), `src/renderer/SettingsPage.tsx` (General: Default agent row), `src/renderer/HousekeepingPicker.tsx`, `src/renderer/ForYouSettings.tsx`, `src/renderer/composer/ModelPicker.tsx`, `src/renderer/composer/send.ts` (`initialChoice(lastRun, preferred)`), `src/renderer/composer/SessionComposer.tsx`, `src/shared/models.ts` (`defaultCompareChoice(source, detected?)`), fixture seed states
- Test: `tests/renderer/Setup.test.tsx`, `tests/renderer/Housekeeping.test.tsx`, `tests/renderer/ForYouSettings*.test.tsx`, `tests/renderer/ModelPicker*.test.tsx`, `tests/shared/models.test.ts`

**Interfaces:**
- Consumes: Task 1 (`OrbitBridge.agents.detect`, `setupState`, `preferredAgent`, `agentFor`, `installedAgents`, `AGENT_PREFERRED_KEY`); Task 2 `housekeepingBackend(stored, fallback)`; Task 3 `forYouChoice(stored, preferred)`.
- Produces: `useAgents(): { detected: DetectedAgents | null; preferred: Provider; stored: string | null; refresh(): Promise<void>; setPreferred(p: Provider): Promise<void> }`; `defaultCompareChoice(source: Provider, detected?: DetectedAgents | null): AgentChoice` (an installed provider other than `source`, Claude then Codex then Gemini order, else today's rule).
- [ ] **Step 1: Failing renderer tests**: with the fixture seeded claude+codex installed and no preferred, the app shows "Welcome to Orbit" with two radios and Gemini dimmed with an Install link; Continue writes `agent.preferred` and the board shows; with all missing, the none state shows three Install links and Check again calls `agents.detect(true)`; with one installed, no setup page; Settings General shows Default agent with installed agents only; Housekeeping picker lists installed backends plus Off and shows "Codex is not installed; using Claude" for a stale explicit Codex; For You picker likewise; model picker marks a missing provider's models "Not installed"; a new session composer starts on the preferred agent's default model; `defaultCompareChoice('claude', {claude:'installed', codex:'missing', gemini:'installed'})` picks Gemini.
- [ ] **Step 2: Implement** using the frontend-design skill, Settings page measure, `@section/design-system` components; install links: Claude Code `https://claude.com/claude-code`, ChatGPT app `https://openai.com/chatgpt/download`, Antigravity per its official page (verify the URL).
- [ ] **Step 3: Run** `pnpm typecheck && pnpm vitest run tests/renderer tests/shared`; pass.
- [ ] **Step 4: Screenshot** both setup states and the Settings rows through the fixture preview (vite + fixture bridge + Playwright on installed Chrome).
- [ ] **Step 5: Commit** `feat(setup): first-run setup page; pickers and defaults follow installed agents (TOOL-6)`.
