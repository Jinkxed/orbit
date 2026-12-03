# Gemini provider (Antigravity CLI over ACP)

Orbit gets a third provider, `gemini`, so Chad can start, steer, interrupt and approve Gemini sessions from Orbit
the way he does Claude and Codex. It drives Google's Antigravity CLI (`agy acp`, Agent Client Protocol v1, JSON-RPC
over stdio). Decided by Chad: ACP, not `agy -p` stream-json, not the deprecated `gemini` CLI.

## Verified against agy 1.5.22 (2026-12-02, probes in /tmp/orbit-acp-probe, fixtures in tests/fixtures/gemini)

- `initialize` advertises `loadSession`, `sessionCapabilities {resume, close, load, list, additionalDirectories}`,
  `promptCapabilities.image: true`. No `fork`.
- `session/new {cwd, mcpServers: []}` returns `sessionId`, `models`, `modes`, and `configOptions`: `model`
  (`gemini-4-hydrogen` on this account), `thought_level` (`low|medium|high|xhigh`), `mode`.
  `_meta.antigravity.tier.id` is `free-tier` on the Workspace starter quota. Unauthenticated: error `-32000
  Authentication required`.
- A turn streams `session/update`: `tool_call` / `tool_call_update` (`kind`, `title`, `name`, `rawInput`,
  `locations`, `status`), `agent_message_chunk` deltas, `usage_update`, `session_info_update` (title),
  `available_commands_update`. `session/prompt` resolves with `{stopReason, usage}` when the turn ends.
- `session/request_permission` arrives as a server request with a **string** id (`"2"`), with
  `options: [{optionId:'allow', kind:'allow_once'}, {optionId:'deny', kind:'reject_once'}]`.
- `session/resume` reopens a session with no history replay. `session/load` replays it (not used).
- `session/cancel` (notification) ends the turn within ms: `session/prompt` resolves `{stopReason:'cancelled'}`.
- Record on disk: `~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`, one step
  per line: `{step_index, source, type, status, created_at, content?, model?, tool_calls?}`; `type` is
  `USER_INPUT` (prompt wrapped in `<USER_REQUEST>…</USER_REQUEST>` plus `<ADDITIONAL_METADATA>` /
  `<USER_SETTINGS_CHANGE>` blocks), `PLANNER_RESPONSE` (text in `content`, or `tool_calls[{name,args}]` with
  JSON-encoded string arg values), `GENERIC` (tool output). `transcript_full.jsonl` sits beside it.
- T3 probes (4 prompts): Orbit reads `transcript_full.jsonl`. `transcript.jsonl` cuts any field over 4 KB to its first
  and last 2 KB around `<truncated N bytes>` (prompts and answers too) and double-encodes args; the full one keeps
  both whole. Over ACP agy offers only `read_file`, `write_file`, `edit_file`, `run_command` (not the headless
  `init.tools` names). A cancelled turn leaves no step; a 503 is a SYSTEM `ERROR_MESSAGE` per retry; a failed tool
  step has `status: "ERROR"` and `error`; an image prompt adds `media: [{mime_type, uri}]` (a file under
  `.user_uploaded`) and an upload note inside `<ADDITIONAL_METADATA>`.

## Scope

In: start, resume, send (steers mid-turn: agy accepts a prompt while a turn runs), interrupt, stop, approvals in
Orbit's UI, model + effort, thread view, launch recovery (`readHistory`), resume command, brand icon, host filter,
compare dialog, `!` shell (provider-agnostic, separate branch).

Out of v1, excluded cleanly (narrowed types, never silently misrouted): outside-session listing (`list` returns
`[]`), approval hooks for outside sessions, Gemini as For You / housekeeping backend, live voice, same-provider
fork (no ACP fork capability), acceptance/bakeoff coverage.

Always: spawn `agy acp --disable-telemetry` (privacy floor). Binary: `ORBIT_GEMINI_BIN` override, else `agy` via the
login-shell lookup (parameterize the existing Claude lookup), else a clear "Antigravity CLI not installed" failure.

Model: catalog lists what the account can run: `gemini-4-hydrogen` ("Gemini 4 Hydrogen"), default effort `high`.
Effort maps to `thought_level` (`low|medium|high|xhigh`; Orbit `max` maps to `xhigh`). Carbon/Neon/Argon get added
when a paid Google Cloud project is connected.

Permissions: one shared `agy acp` process serves all Gemini runs, so permission profile is applied in-band:
`full` answers `session/request_permission` with the `allow_once` option immediately (no `request.opened`);
`auto` surfaces it. `ORBIT_FORCE_PROMPTS=1` forces surfacing, as for Codex.

## Tasks

### T1 Foundation (sequential, first)
- `PROVIDERS` gains `'gemini'`. Fill every `Record<Provider, …>` the map found: `DEFAULT_MODEL`, `forkBlocked`
  (gemini same-provider fork blocked), `brands.tsx` `PATHS` (Gemini sparkle) + `HOST` ("Google"),
  `send.ts` `PROVIDER_LABEL` ("Gemini"), `OutsideRow.opensIn`, renderer fixtures.
- Narrow, don't fill, the excluded subsystems: hook providers (`HOOKS`, `APPROVAL_HOOK_KEYS`, the index.ts loop,
  `parseForwarded`), `isForYouProvider` + `FOR_YOU_DEFAULTS`, `HousekeepingBackend = 'claude'|'codex'` (fixes bakeoff
  typecheck too), and `ForYouSettings` / `HousekeepingPicker` literal lists stay two-provider.
- `HostFilter` `HOSTS` and `compare.ts:65` use `PROVIDERS` / `isProvider`.
- `resumeCommand` (shared/runs.ts) gives `agy --resume <id>` for gemini.
- `MODEL_CATALOG` entry + `findModel` coverage.
- Tests that build `{ claude, codex }` add `gemini: new FakeAdapter('gemini')`; `REAL_SOURCES` gets a gemini source
  stub until T3 lands.
- Exit: `pnpm typecheck && pnpm test` green with gemini present but no real adapter (index.ts may wire a
  placeholder that fails runs with "not wired" only until T2 merges back; nothing ships in between).

### T2 Adapter (after T1; parallel with T3)
- Lift `codex/rpc.ts` to `providers/jsonrpc.ts`: name parameter for messages, string **and** numeric ids for both
  responses and server requests, `RequestId` local type. Codex keeps working unchanged (its tests are the check).
- `providers/gemini/binary.ts`, `providers/gemini/adapter.ts`, modeled on the Codex adapter: lazy single child,
  `initialize` (clientCapabilities: no fs, no terminal), `Authentication required` mapped to a "Sign in to the
  Antigravity CLI: run `agy` in a terminal" failure; `start` = `session/new` + `session/set_config_option`
  (model, thought_level) + `run.started`; `resume` = `session/resume`, idempotent and de-duplicated;
  `send` = `session/prompt` (text + image blocks), turn-long and untimed; `interrupt` = `session/cancel`;
  `stop`/`dispose`; `answer` maps `accept→allow_once`, `decline→reject_once`, `RequestGoneError` when gone.
  `acceptForSession→allow_always` only if agy scopes `allow_always` to the session; first check (agy permissions
  docs plus a probe of `~/.gemini/antigravity-cli/settings.json` before/after) whether it writes a persistent rule.
  If it persists, Gemini requests don't offer accept-for-session (Orbit never widens a grant beyond what it says); child death mirrors Codex `onChildGone`.
- Events: `turn.started` when a prompt goes out; `tool.started {name, summary: title, paths: locations}` on
  `tool_call`; message chunks accumulate and flush as `message final:false` at a tool boundary and `final:true`
  when the prompt resolves `end_turn`; `turn.completed` on any stopReason (`cancelled` included);
  `run.failed` on a prompt error; heartbeats for other updates. Never echo user messages.
- `readHistory` delegates to T3's `readGeminiHistory`.
- `tools: 'none'` throws (For You excluded).
- Tests: `tests/main/providers/fakeAcpAgent.ts` replays `tests/fixtures/gemini/*.jsonl` like `fakeAppServer.ts`,
  pausing at server requests; cover start, approval accept/decline, profile `full` auto-allow, cancel,
  child death mid-turn, auth-required, resume idempotency, string-id requests.
- Wire in index.ts (supervisor, ForYou record if still `Record<Provider>`, dispose on quit).

### T3 Record (after T1; parallel with T2)
- `providers/gemini/transcript.ts`: `geminiRecordPath(id)`, `readGeminiHistory(id): ProviderHistory | null`
  (turn = USER_INPUT up to the next USER_INPUT; `assistantFinal` = last `PLANNER_RESPONSE.content`; status from
  step status; `precision: 'ms'`... check `created_at` granularity: it is whole seconds, so `'s'`; `model` from the
  last step). Strip the `<USER_REQUEST>` wrapper and metadata blocks to recover the user's text.
- Gemini `SessionSource` in `src/main/outside/sources/gemini.ts`: `recordPath`, `parseThread` (user / assistant /
  tool items; tool output from the following `GENERIC` step), `list → []`. Register in index.ts `sources`.
- `toolViews.ts`: a `GEMINI_TOOLS` map keyed on agy tool names (`write_file`, `run_command`, `view_file`, …: take
  the names from `init.tools` in a real stream-json run) so tool rows render with the right icons and summaries.
- `describePending` gemini branch for ACP permission prompts (title, kind, command or diff path).
- Tests on the real fixture transcript, plus truncated/partial-line and missing-file cases.

### T4 Verify, gate, ship (after T2 + T3 merge back)
- Real app: `pnpm build`, launch, start a Gemini session in a scratch folder, approve a write and a command,
  interrupt one turn, quit and relaunch, resume. Screenshot each. Starter quota is weekly: keep turns tiny.
- /simplify, then /codex-review, then /code-review on `git diff main...HEAD`; ship with `worktree.mjs ship`.
