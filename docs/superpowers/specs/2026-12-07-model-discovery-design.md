# Model discovery (TOOL-309)

## Why

Orbit's model picker comes from a list fixed in code (`src/shared/models.ts`). It goes stale whenever a provider ships a
model, and it cannot tell what the signed-in account may run: Chad saw only Gemini 4 Hydrogen and could not tell whether
Neon was missing from Orbit or from his account. The picker should show what each CLI says the account can use.

## Goals

- Ask Claude Code, Codex and the Antigravity CLI which models the account can use, and build the picker from that.
- By default the picker shows each provider's current models: the newest version of each model family the account
  offers. A new version replaces the old one in the picker with no code change.
- Settings > Providers has a checklist of each provider's models: current ones checked, older ones unchecked. Checking an
  older model adds it to the picker; unchecking a current one takes it out.
- Effort levels and fast mode per model come from what the CLI reports, where it reports them.

## Non-goals

- Paid Google Cloud paths for Gemini (Workspace sign-in only; agy lists what that account offers).
- Changing which model a new session defaults to (`DEFAULT_MODEL` stays as is).
- Pricing models the price table does not know: their cost shows as unknown, never a guess.

## Anti-goals

- A picker that is empty or broken because a CLI could not be asked. Orbit always has a list: the last one discovered
  (saved on disk), else the built-in list.
- A model a run already uses becoming unknown: restored runs, adopted sessions and switch menus keep resolving it.
- New process starts on every picker open. Discovery runs at launch, on a slow interval, and on Check again.

## What each CLI reports (probed 2026-12-07)

- **Claude Code 2.1.319**: the `initialize` control request's answer carries `models` (14 entries). Each has `value`
  (an alias such as `default`, `opus`, `sonnet`, `fable`, or a full id), `resolvedModel`, `displayName`, `description`,
  `supportedEffortLevels`, `supportsFastMode`. No current/older flag. `default` and `opus` both resolve to
  `claude-opus-5-5`; `fable` resolves to `claude-fable-5-1` while `claude-fable-5-2` is listed on its own. Older entries
  reach back to Opus 4.6, Sonnet 4.6 and Haiku 4.5 (`claude-haiku-4-5-20251001`).
- **Codex app-server** `model/list` with `includeHidden: true` (paginated): 12 models with `id`, `displayName`,
  `hidden`, `isDefault`, `upgrade`, `supportedReasoningEfforts`, `serviceTiers` (`priority` = fast). Non-hidden still
  includes older ones (GPT-6-Sol, GPT-6-Astra, GPT-5.6-Luna). Hidden includes internal entries (`codex-auto-review`,
  `gpt-reserve`).
- **agy 1.5.25** `agy models`: tab-separated lines, one per model and thinking level
  (`gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)`). Only Hydrogen on the Workspace starter tier.

## Approaches considered

1. **Newest version per family (picked).** Orbit parses each id into a family and a version and calls the newest
   version of each family current. Works the same for all three providers and promotes new versions on its own.
2. Trust each CLI's own flags. Claude has none (all 14 would show); Codex's visible set keeps older models (8 would
   show). Rejected.
3. Keep a hand-maintained list of current models. This is what Orbit does now. Rejected.

Older models: one checklist per provider in Settings > Providers (picked) over a single "Show older models" switch,
because it also lets Chad hide current models he never uses.

## Design

### Catalog registry (shared)

`src/shared/models.ts` keeps its synchronous API (`findModel`, `modelLabel`, `effortsFor`, `supportsFast`,
`choiceForModel`, `switchableModels`, ...), used from about 20 files in main and renderer. `MODEL_CATALOG` becomes the
built-in seed; the live catalog is the seed merged with discovered models (`setDiscovered(provider, models)`), the
discovered entry winning for a model both know. Seed ids stay resolvable whether or not discovery lists them, so
stored runs never go unknown.

`ModelInfo` gains `current: boolean`, `efforts?: string[]` (the model's own levels; absent means its provider's),
and keeps `fast`. `effortsFor` and `supportsFast` read the per-model values.

Family and version per provider (my call): Claude `claude-<family>-<version parts>[-<yyyymmdd>]`; Codex
`gpt-<version>-<family>`; Gemini `gemini-<version>-<family>`. Version compares part by part. An id that does not parse
is its own family (so it counts as current). Codex entries marked `hidden` are never current. Claude aliases are merged
into the model they resolve to; the `default` entry is dropped.

### Which models show (shared + settings)

Setting `models.shown`: a map of model id to boolean, overrides only. A model shows in pickers when its override says
so, else when it is current. So a new current version shows without anyone touching Settings, and an older one Chad
checked stays checked. A run's own model always shows in that run's menus, enabled or not.

Picker layout keeps today's shape: a top section (the current Opus, the current GPT Sol, the current GPT Astra, found
by family so a new version takes the slot) and the rest under More.

### Discovery (main)

A model service beside the usage service: reads each installed, shown provider at launch, every 24 hours while Orbit
is in view, and on Settings > Providers' Check again. Results are saved to `models.json` in the data root and pushed
to the renderer as a `models` change. A failed read keeps the last good list and logs why.

- Claude: start `claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence
  --setting-sources ''` in a scratch folder (as the usage read does), send `initialize`, read the `control_response`,
  stop the process.
- Codex: `model/list` (`includeHidden: true`, following `nextCursor`) on Orbit's own app-server, as the rate-limit read
  does.
- Gemini: `agy models` through the usage runner; strip the thinking-level suffix and merge duplicates.

`ORBIT_USAGE=0` and smoke skip discovery too (same switch: no CLI reads in the background).

### Renderer

A `ModelsProvider` (like `AgentsProvider`) reads the catalog at start and on each `models` change, applies it to the
shared registry, and re-renders its consumers (`useModels`). The picker, run settings, For You settings and the
supported-features table read through it. Settings > Providers shows, under each installed and shown provider, a
Models checklist: current models first, then older ones.

## Left to the builder

File layout, test structure, exact copy for the checklist heading, and the discovery interval wiring.
