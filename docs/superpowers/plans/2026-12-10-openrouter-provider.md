# OpenRouter provider (TOOL-410)

## Intent

Chad wants OpenRouter's two router models, Auto (`openrouter/auto`) and Auto Code (`openrouter/auto-code`), pickable
for any session the way Sol or Opus are, set up from Settings > Providers. TOOL-372 assessed it; the 2026-12-09 bakeoff
ran Auto Code through Codex for real. This makes that path a product feature.

## Decisions (Chad, 2026-12-10)

- OpenRouter gets its own band in Settings > Providers: API key, key usage (today, week, month, limit remaining),
  Auto and Auto Code checkboxes, Show. Its sessions carry an OpenRouter mark on cards, the thread header and picker rows.
- Sessions run on the Codex engine: provider stays `codex`; the model's `route: 'openrouter'` marks it.
- Cost: per-session cost says "Billed by OpenRouter" (`SessionCost.billedBy`); the band shows the key's real spend.
  No price-table guess for routed models.
- Key: pasted in Settings, kept in the macOS Keychain, write-only from the window; else `OPENROUTER_API_KEY` from the
  shell environment Orbit adopted at launch.
- Housekeeping and Tasks stay on their current models (routed models are kept out of `providerCatalog`).
- A running session never switches route (Codex cannot change a thread's provider): `switchableModels` stays on the route.
- Cost tier and allowed models are OpenRouter's routing settings, linked from the band. Orbit does not set them.

## Approaches considered

1. **Codex route (picked).** Codex's per-thread `modelProvider` plus a `config.model_providers` entry with
   `wire_api: "responses"`. Proven by probe on 2026-12-10 (codex-cli 0.174.0-alpha.17, temp CODEX_HOME, local stand-in
   server): thread/start accepted `modelProvider: "orbit-openrouter"` with the provider in `config`; turn/start sent
   `POST /api/v1/responses` with `Authorization: Bearer <auth command output>`, `model: openrouter/auto-code`,
   `store: false`, `reasoning: {effort, summary}`; a 401 came back as an ordinary turn error. Codex warns once that
   model metadata for `openrouter/auto-code` is unknown and uses fallback metadata.
2. Orbit's own agent loop against OpenRouter: far larger, duplicates what Codex does.
3. Claude Code through OpenRouter's Anthropic endpoint: unproven here.
4. A local relay for exact per-session cost (the bakeoff's): rejected for v1, adds a failure point in the request path.

## How it works

- **Key.** `/usr/bin/security` with Keychain service `Orbit OpenRouter`, account `openrouter`. Write through
  `security -i` on stdin (`add-generic-password -U -s ... -a ... -w <key>`), so the key never appears in a process
  list; the key is validated against `OPENROUTER_KEY_PATTERN` first, so it cannot break the command line. Read with
  `security find-generic-password -s ... -a ... -w` (exit 44: none). Remove with `delete-generic-password`. Probed
  2026-12-10: write, silent read, delete all work.
- **Codex wiring.** For a run whose model has `route: 'openrouter'`, thread/start, thread/resume and thread/fork carry
  `modelProvider: 'orbit-openrouter'` and `config.model_providers['orbit-openrouter']`, deep-merged into the `config`
  the adapter already builds (mcp_servers). Provider entry: `name: 'OpenRouter'`, `base_url:
  'https://openrouter.ai/api/v1'`, `wire_api: 'responses'`, and one auth command for both sources:
  `/bin/sh -c OPENROUTER_AUTH_SCRIPT orbit-openrouter /usr/bin/security find-generic-password -s <service> -a
  openrouter -w`, the script (route.ts) running its arguments, else, only when none is saved (security's exit 44),
  printing `$OPENROUTER_API_KEY` (the server's shell key; probed against a local stand-in). A thread therefore follows a
  key saved or removed after it started. No key: the start fails at once
  with "Add an OpenRouter key in Settings > Providers". A run on the shell key is refused while Orbit's app-server
  still holds an older OPENROUTER_API_KEY (kept for running turns; a server recorded before keys were is read as
  holding none), and a thread taken back at launch with no key is followed but takes no new turn until there is one.
  Between OpenRouter and Codex's own models a fork carries the parent's context, so a running turn does not block it.
  A resumed thread gets the route only when Codex
  recorded it on `orbit-openrouter`, so a session on a user's own OpenRouter provider keeps it. The TUI terminal resumes
  a routed thread on its route first. "Open in Codex" and `codex resume` are not offered for routed sessions (the
  provider exists only in Orbit's params). Codex's sub-agent and archive listings ask every model provider.
  Known limit: Codex's connection still requires a ChatGPT sign-in, so OpenRouter does not run without one.
- **Spend.** `GET https://openrouter.ai/api/v1/key` with the key: `data.usage`, `usage_daily`, `usage_weekly`,
  `usage_monthly`, `limit`, `limit_remaining`, `label`. 401 means the key is not valid. Read when the band asks
  (refresh, as the band opens), after a save, and never on a timer or at launch; not at all with `ORBIT_USAGE=0` or
  in smoke, except a save's key check. A Keychain that cannot be read (locked, denied) leaves no key in use for status,
  spend and runs alike, as the auth script does: it may hold a saved key, so the shell's is never used in its place.
- **Cost.** `sessionCost` puts buckets on an `openrouter/` model into `billedBy: ['OpenRouter']`, not `unpriced`.
- **Catalog.** `OPENROUTER_MODELS` are seeded after Codex's, never retired by Codex discovery, outside
  `providerCatalog`, listed by `routeCatalog('openrouter')` and `pickerRows().openrouter`. No efforts, no fast mode.
- **Visibility.** `openRouterOffered(status, hidden)`: a key and not hidden (`openrouter.hidden` = "true"). Codex not
  installed dims the rows like any Codex model.

## Tasks

1. Shared foundation (done, 7a05549b): `src/shared/openrouter.ts`, `ModelInfo.route`, `routeCatalog`,
   `pickerRows().openrouter`, `switchableModels` route rule, `SessionCost.billedBy` + `costLines`, bridge
   `openrouter.*` and `{kind:'openrouter'}` event, preload, fixture stub.
2. Main (one agent): `src/main/openrouter/` (keychain, key source, spend read, status service with broadcast), IPC
   handlers, Codex adapter wiring on start/resume/fork (deep-merge config), refusal without a key, supervisor/IPC
   setModel refusing a cross-route switch, cost `billedBy`, `session_cost` tool text, tests.
3. Renderer (one agent): `useOpenRouter` state hook, OpenRouter band in `ProvidersSettings` (key field, save/remove,
   source line, spend lines, routing and keys links, Show, Auto/Auto Code checklist), OpenRouter mark (`brands.tsx`),
   route-aware badge on cards/thread header/search, picker rows under More with the mark when offered, fixture preview
   seed (`?openrouter=key`), tests, screenshots via the fixture preview.
4. Gate: simplify, codex-review, code-review; live check of a real Auto Code turn in a temp folder; ship.
