# Model discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The model picker lists what each provider's CLI says the account can use, showing current models by default, with older ones turned on per model in Settings > Providers.

**Architecture:** `src/shared/models.ts` keeps its synchronous API but reads a live catalog: the built-in seed merged with discovered models. A main-process model service asks each CLI at launch, every 24 h in view, and on Check again, saves `models.json` in the data root and broadcasts a `models` change. A renderer `ModelsProvider` applies the catalog to the shared registry and re-renders pickers and Settings.

**Tech Stack:** TypeScript, Electron, React, vitest (`node --run test`), Orbit design system (`@orbit/design-system`).

**Spec:** `docs/superpowers/specs/2026-12-07-model-discovery-design.md`

## Global Constraints

- Verification floor per change: `pnpm typecheck && node --run test -- <files>`; full `node --run test` before the gate.
- Process starts wait on the process, not a clock (AGENTS.md): no new per-call timeouts beyond the existing `USAGE_TIMEOUT_MS` pattern for CLI reads; tests use `waitUntil`, no per-test limits.
- Discovery is skipped when `readsUsage(process.env, SMOKE)` is false (`ORBIT_USAGE=0`, smoke).
- Only installed, shown providers are asked (the usage service's `visible()`).
- No vendor-specific UI copy beyond provider names; no em dashes in copy, comments or docs.
- Fixtures are scrubbed: no account ids, emails, org names or spend (Claude's descriptions say "Org default"; replace with "Default").
- Settings key: `models.shown`, value JSON `Record<string, boolean>` (overrides only).
- Data file: `join(orbitHome(), 'models.json')`, written with `writePrivateJson`.
- Change event: `{ kind: 'models' }`. Bridge: `models.get(): Promise<DiscoveredModels>`, `models.refresh(): Promise<DiscoveredModels>`.

## Review Focus

1. First launch with no `models.json` and a CLI that fails (signed out, not installed): the picker shows the seed catalog and works. (Task 1 test `seed only`, Task 2 test `failed read keeps last list`.)
2. A run whose model is older, unchecked, or no longer listed by its CLI: it still resolves (`findModel`), and its own model shows in its menus. (Task 1 test `run model always switchable`, Task 3 test `picker shows the chosen model even when not shown`.)
3. Claude aliases that resolve to an older model than a listed full id (`fable` resolves to 5.1 while `claude-fable-5-2` is listed): one entry per resolved model, Fable 5.2 current. (Task 2 parse test.)
4. A `models.shown` override for an id no longer in the catalog, or malformed JSON in the setting: ignored, nothing throws. (Task 1 test.)
5. A provider hidden in Settings: not asked, and its models are absent from the picker and Settings. (Task 2 service test, Task 3 settings test.)

---

### Task 1: Shared catalog registry, families and shown rules

**Files:**
- Create: `src/shared/modelFamilies.ts`
- Modify: `src/shared/models.ts`, `src/shared/types.ts` (ChangeEvent, OrbitBridge.models)
- Test: `tests/shared/modelFamilies.test.ts`, `tests/shared/models.test.ts`

**Interfaces:**
- Produces (in `src/shared/models.ts`):
  - `interface ModelInfo { id; provider; label; fast?: true; fastSince?: string; current?: boolean; efforts?: readonly string[] }` (`current` absent on seed entries means current).
  - `type DiscoveredModels = Partial<Record<Provider, ModelInfo[]>>`
  - `SEED_CATALOG: ModelInfo[]` (today's `MODEL_CATALOG` contents; `MODEL_CATALOG` is removed, callers move to `catalog()`).
  - `setDiscovered(models: DiscoveredModels): void` (replaces the discovered set; per provider, a discovered entry replaces the seed entry with the same id; seed ids not discovered stay, marked `current: false` when that provider was discovered).
  - `catalog(): ModelInfo[]`, `providerCatalog(provider: Provider): ModelInfo[]` (current first, then by family, newest first).
  - `MODELS_SHOWN_KEY = 'models.shown'`, `parseShown(raw: string | null): Record<string, boolean>` (bad JSON or non-boolean values give `{}` / are dropped).
  - `modelShown(model: ModelInfo, shown: Record<string, boolean>): boolean` (override, else `current !== false`).
  - `pickerRows(shown, keep?: string): { top: string[]; more: string[] }` (top: current model of families `claude/opus`, `codex/sol`, `codex/astra`, in that order; more: every other shown model, provider order then `providerCatalog` order; `keep` is always included).
  - `effortsFor` returns `model.efforts ?? PROVIDER_EFFORTS[provider]`; `switchableModels(run)` uses `pickerRows({}, run.model)` filtered to the run's provider (enabled rows plus the run's own; takes `shown` as a second optional parameter).
  - `PICKER_ORDER`, `PICKER_MORE` removed; `MORE_FIRST` ordering (Fable, Sonnet, Haiku first under More) kept inside `pickerRows` for Claude.
- Produces (in `src/shared/modelFamilies.ts`):
  - `parseModelId(provider: Provider, id: string): { family: string; version: number[] } | null`. Claude `claude-<family>-<n>[-<n>...][-yyyymmdd]` (date dropped); Codex `gpt-<n.n...>-<family>`; Gemini `gemini-<n.n...>-<family>`.
  - `markCurrent(provider: Provider, models: ModelInfo[]): ModelInfo[]` (newest version per family gets `current: true`, others `false`; an unparseable id is current unless already `current: false`; never flips an entry discovery marked `current: false`, which is how Codex `hidden` arrives).
- Produces (in `src/shared/types.ts`): ChangeEvent `| { kind: 'models' }`; `OrbitBridge.models: { get(): Promise<DiscoveredModels>; refresh(): Promise<DiscoveredModels> }`.

- [ ] **Step 1: Write failing tests**
  - `modelFamilies.test.ts`:
    - `parseModelId('claude','claude-haiku-4-5-20251001')` equals `{ family: 'haiku', version: [4,5] }`; `('claude','claude-opus-5')` equals `{ family:'opus', version:[5] }`; `('codex','gpt-6.2-sol')` equals `{ family:'sol', version:[6,2] }`; `('codex','gpt-5.6-luna')` equals `{ family:'luna', version:[5,6] }`; `('gemini','gemini-4-hydrogen')` equals `{ family:'hydrogen', version:[4] }`; `('codex','codex-auto-review')` is `null`.
    - `markCurrent('codex', [gpt-6-sol, gpt-6.2-sol, gpt-6.1-sol, gpt-6-luna, gpt-5.6-luna])` marks only `gpt-6.2-sol` and `gpt-6-luna` current.
    - `markCurrent('claude', [...])` with Opus 5.5, Opus 5, Opus 4.8, Fable 5.2, Fable 5.1, Fable 5, Sonnet 5.5, Haiku 5.5, Haiku 4.5 marks current exactly: Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5.
    - An entry passed in with `current: false` stays false even when newest in its family.
  - `models.test.ts` (reset with `setDiscovered({})` in `beforeEach`):
    - `seed only`: with nothing discovered, `providerCatalog('gemini')` is `[gemini-4-hydrogen]` and `pickerRows({})` top is `['claude-opus-5-5','gpt-6.2-sol','gpt-6.2-astra']`.
    - discovered `gpt-6-luna` (current) appears under `more`; discovered `gpt-6-sol` (current false) does not appear unless `shown['gpt-6-sol'] === true`.
    - `shown['claude-haiku-5-5'] = false` removes Haiku 5.5 from `more`.
    - `run model always switchable`: `switchableModels({ origin:'orbit', outside:null, model:'gpt-6-sol' })` contains `gpt-6-sol` after it was discovered with `current:false`.
    - a seed id not in a provider's discovery still resolves (`findModel('claude-opus-5-5')` after `setDiscovered({ claude: [] })` is defined, with `current: false`).
    - `effortsFor` returns a discovered model's own `efforts` when set.
    - `parseShown('not json')` is `{}`; `parseShown('{"a":true,"b":"x"}')` is `{ a: true }`.
    - when discovery adds `claude-opus-6` (current) and Opus 5.5 becomes `current:false`, `pickerRows({}).top[0]` is `claude-opus-6`.

- [ ] **Step 2: Run** `node --run test -- tests/shared/modelFamilies.test.ts tests/shared/models.test.ts`; expected FAIL (missing exports).

- [ ] **Step 3: Implement** the interfaces above. Update every `MODEL_CATALOG`, `PICKER_ORDER`, `PICKER_MORE` caller to compile (`ForYouSettings.tsx`, `SupportedFeatures.tsx`, `ModelPicker.tsx`) with `catalog()` / `pickerRows({})` only; their real behavior changes land in Task 3.

- [ ] **Step 4: Run** the two test files, then `pnpm typecheck` and the existing `tests/renderer/ModelPicker.test.tsx tests/renderer/Composer.test.tsx tests/shared`; expected PASS (existing tests unchanged in meaning).

- [ ] **Step 5: Commit** `TOOL-309: live model catalog with families and shown rules`.

---

### Task 2: Discovery in main (parsers, service, wiring)

Depends on Task 1. Runs in parallel with Task 3.

**Files:**
- Create: `src/main/models/parse.ts`, `src/main/models/fetch.ts`, `src/main/models/service.ts`
- Create fixtures: `tests/fixtures/models/claude-initialize.json`, `tests/fixtures/models/codex-model-list.json`, `tests/fixtures/models/agy-models.txt`
- Modify: `src/main/providers/codex/adapter.ts` (add `listModels`), `src/main/app.ts`, `src/main/ipc.ts`, `src/preload/index.ts`
- Test: `tests/main/models/parse.test.ts`, `tests/main/models/service.test.ts`, codex adapter test file that covers `readRateLimits` (add `listModels` beside it)

**Interfaces:**
- Consumes: `ModelInfo`, `DiscoveredModels`, `markCurrent`, `setDiscovered` from Task 1.
- Produces:
  - `parseClaudeModels(models: unknown): ModelInfo[]`: drops `value === 'default'`; id is `resolvedModel ?? value`; one entry per id (first wins, but a full-id entry's label beats an alias's); label `displayName`; `efforts` from `supportedEffortLevels`; `fast: true` when `supportsFastMode`; then `markCurrent('claude', ...)`.
  - `parseCodexModels(data: Model[]): ModelInfo[]`: id `id`; label = seed label when the seed knows the id, else `displayName` with its last `-` before the family replaced by a space (`GPT-6-Luna` becomes `GPT-6 Luna`); `efforts` from `supportedReasoningEfforts[].reasoningEffort`; `fast` when `serviceTiers` has id `priority`; `current: false` when `hidden`; then `markCurrent('codex', ...)`.
  - `parseAgyModels(stdout: string): ModelInfo[]`: tab-separated lines, skip lines without a tab (the "Fetching available models..." line), strip `THOUGHT_LEVEL_SUFFIX` from the id and ` (Level)` from the label, merge duplicates; then `markCurrent('gemini', ...)`.
  - `CodexAdapter.listModels(signal?: AbortSignal): Promise<Model[]>`: `model/list` with `{ includeHidden: true, cursor }` until `nextCursor` is null, on Orbit's app-server, with the call timeout as `readRateLimits` does.
  - `fetchClaudeModels(signal?, spawnChild = spawn, bin = claudeBin): Promise<ModelInfo[]>`: runs `claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --setting-sources ''` in a `scratchFolder()` with `claudeChildEnv()`, writes `{type:'control_request',request_id:'models',request:{subtype:'initialize'}}`, resolves on the `control_response` with that id, then stops the child (`stopper`) and removes the folder and `removeScratchProject`. Rejects with the CLI's stderr line when it exits first. No clock beyond `USAGE_TIMEOUT_MS`.
  - `fetchCodexModels(codex: Pick<CodexAdapter,'listModels'>, signal?)`, `fetchAgyModels(signal?, run = runCli, bin = agyBin)` (args `['models']`).
  - `createModelService(deps: { visible(): Provider[]; fetchers: Record<Provider, (signal: AbortSignal) => Promise<ModelInfo[]>>; file: string; onChange(): void; active?(): boolean; now?: () => number }): ModelService` with `snapshot(): DiscoveredModels`, `refresh(providers?: Provider[]): Promise<DiscoveredModels>`, `start()`, `resume()`, `stop(): Promise<void>`. On creation it loads `file` (bad or missing file: empty) and calls `setDiscovered`. A successful read replaces that provider's list, saves the file, calls `setDiscovered` and `onChange` when the list changed. A failed read keeps the last list and `console.warn`s why. `MODELS_REFRESH_MS = 24 * 60 * 60_000`, interval skipped while not `active()`, `resume()` catches up when the last full read is that old. Snapshot includes visible providers only.
  - IPC: `orbit:models:get` (snapshot), `orbit:models:refresh` (refresh all visible). Check again (`onAgentsChecked`) also calls `models.refresh()`; showing a provider (`HIDDEN_KEY` change) refreshes it as usage does.

- [ ] **Step 1: Write the fixtures** from the 2026-12-07 probes recorded in the spec: Claude's 14 entries (`default`, `opus`, `claude-opus-5`, `sonnet`, `claude-sonnet-5`, `claude-fable-5-2`, `fable`→`claude-fable-5-1`, `haiku`→`claude-haiku-5-5`, `claude-haiku-4-5-20251001`, `claude-fable-5`, `claude-opus-4-8`, `claude-opus-4-7`, `claude-opus-4-6`, `claude-sonnet-4-6`; fast on default, opus, claude-opus-5, claude-opus-4-8); Codex's 12 (`gpt-6.2-sol` default, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-reserve` hidden, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol` hidden upgrade `gpt-6.2-sol`, `gpt-5.6-terra` hidden upgrade `gpt-6.1-terra`, `gpt-5.6-luna`, `codex-auto-review` hidden; all with `priority` tier); agy's 5 lines as printed.

- [ ] **Step 2: Write failing tests**
  - parse: Claude fixture gives ids `claude-opus-5-5, claude-opus-5, claude-sonnet-5-5, claude-sonnet-5, claude-fable-5-2, claude-fable-5-1, claude-haiku-5-5, claude-haiku-4-5-20251001, claude-fable-5, claude-opus-4-8, claude-opus-4-7, claude-opus-4-6, claude-sonnet-4-6` (13, no `default`), current exactly Opus 5.5, Sonnet 5.5, Fable 5.2, Haiku 5.5; `claude-opus-5-5` has `fast: true` and label `Opus 5.5`.
  - parse: Codex fixture current exactly `gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6-luna`; `codex-auto-review` and `gpt-reserve` present with `current: false`; `gpt-6-luna` label `GPT-6 Luna`; `gpt-6.2-sol` label `GPT-6.2 Sol` (seed).
  - parse: agy fixture gives one model `{ id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', current: true }`.
  - service: `failed read keeps last list` (a fetcher resolving then rejecting leaves the snapshot and file unchanged, no second `onChange`); `hidden provider not asked` (visible `['claude']` never calls the codex fetcher, snapshot has only claude); loads an existing file at creation and `findModel` resolves its ids; a corrupt file loads as empty without throwing; unchanged list makes no `onChange`.
  - codex `listModels` follows `nextCursor` across two pages (fake rpc as the `readRateLimits` tests do).

- [ ] **Step 3: Run** the new tests; expected FAIL.

- [ ] **Step 4: Implement** the interfaces; wire in `app.ts` beside `createUsageService` (start and stop with it, same `readsUsage` gate, `resume` on focus where usage resumes), `ipc.ts`, `preload/index.ts`.

- [ ] **Step 5: Run** new tests, `pnpm typecheck`, and `node --run test -- tests/main/usage tests/main/ipc`; expected PASS.

- [ ] **Step 6: Live check** in a temp data root: `ORBIT_HOME=$(mktemp -d)` script that calls the three fetchers once against the real CLIs and prints ids and current flags; expected the lists above. Stop every process it started (`ps` check).

- [ ] **Step 7: Commit** `TOOL-309: discover models from Claude Code, Codex and agy`.

---

### Task 3: Renderer: provider, picker, Settings checklist

Depends on Task 1. Runs in parallel with Task 2 (uses the bridge types from Task 1; the fixture bridge stands in for main).

**Files:**
- Create: `src/renderer/state/useModels.ts`, `src/renderer/ModelsSettings.tsx`
- Modify: `src/renderer/main.tsx` (wrap in `ModelsProvider` inside `AgentsProvider`), `src/renderer/composer/ModelPicker.tsx`, `src/renderer/composer/RunSettings.tsx`, `src/renderer/ForYouSettings.tsx`, `src/renderer/SupportedFeatures.tsx`, `src/renderer/ProvidersSettings.tsx`, `src/renderer/Settings.module.css` (only if the checklist needs a row style), `src/renderer/fixtures/goals.fixture.ts` (bridge `models.get/refresh`, seed with the Task 2 fixture lists as `ModelInfo[]`)
- Test: `tests/renderer/ModelPicker.test.tsx`, `tests/renderer/ModelsSettings.test.tsx`, `tests/renderer/useModels.test.tsx`

**Interfaces:**
- Consumes: Task 1's `setDiscovered`, `providerCatalog`, `pickerRows`, `modelShown`, `parseShown`, `MODELS_SHOWN_KEY`, bridge `models`.
- Produces: `ModelsProvider({ bridge: Pick<OrbitBridge,'models'|'settings'|'onChange'>, children })`; `useModels(): { version: number; shown: Record<string, boolean>; setShown(id: string, on: boolean): Promise<void> }` (reads `models.get()` at start and on each `models` change, calls `setDiscovered`, bumps `version`; reads `MODELS_SHOWN_KEY` at start and on its `settings` change; `setShown` writes the merged map, optimistic, restoring on a failed write and rejecting); `ModelsSettings({ provider })`.

- [ ] **Step 1: Write failing tests**
  - `ModelPicker`: with discovered Codex models, `GPT-6 Luna` is an option under More and `GPT-6-Sol` is not; with `shown['gpt-6-sol']=true` it is; `picker shows the chosen model even when not shown` (choice `gpt-6-sol` with no override lists it); a `models` change event adding `claude-opus-6` (current) puts `Opus 6` first in the list.
  - `ModelsSettings`: for Claude, lists current models (Opus 5.5, Sonnet 5.5, Fable 5.2, Haiku 5.5) checked, then older ones unchecked; toggling `Haiku 4.5` writes `models.shown` with `{"claude-haiku-4-5-20251001":true}`; a failed write shows the save error and restores the box.
  - `ProvidersSettings`: a hidden provider shows no Models list; a shown installed one does.
  - `useModels`: malformed `models.shown` reads as no overrides.

- [ ] **Step 2: Run** them; expected FAIL.

- [ ] **Step 3: Implement.** Picker rows come from `pickerRows(shown, value)` filtered by hidden providers, as today. RunSettings passes `shown` to `switchableModels`. For You model choices are the provider's shown models plus the stored one. SupportedFeatures lists `providerCatalog(p)` shown models. Checklist: under each installed, shown provider in `ProvidersSettings`, a `Models` label then one `InputControlItem` checkbox per model (current first, then older), the same component and spacing as the Show box; no new card or fill. Use the frontend-design skill for this UI.

- [ ] **Step 4: Run** the tests, `pnpm typecheck`, then `node --run test -- tests/renderer`; expected PASS.

- [ ] **Step 5: Look at it** with the fixture preview (vite + fixture bridge + Playwright on installed Chrome, per the renderer fixture preview workflow): screenshot Settings > Providers and the open picker with More expanded, light and dark. Compare spacing with the Show and Chrome lines beside it.

- [ ] **Step 6: Commit** `TOOL-309: picker and Settings read the discovered models`.

---

### Task 4: Whole-branch verification

- [ ] `pnpm typecheck && node --run test` green.
- [ ] `ORBIT_HOME=$(mktemp -d) pnpm dev` (never the real root): after launch, Settings > Providers lists each provider's models from the real CLIs; the picker shows Opus 5.5, GPT-6.2 Sol, GPT-6.2 Astra on top, and Luna under More. Screenshot. Stop the dev server and check `ps`.
- [ ] Update TOOL-309 with what shipped.
