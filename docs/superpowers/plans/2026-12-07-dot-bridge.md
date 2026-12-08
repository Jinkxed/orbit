# ChatGPT dot in Orbit: plan

Spec: `docs/superpowers/specs/2026-12-07-dot-bridge-design.md`. Every step is test first. Tests never touch chatgpt.com: the client takes a base URL and a fetch, and tests run a fake server built from scrubbed shapes (memory `scrub-real-cli-fixtures`).

## 0. Foundation (one pass, before anything fans out)

- `src/shared/types.ts`: `PROVIDERS` gains `dot`. Every `Record<Provider, ...>` the compiler names gets a dot value: no efforts, default model `dot`, `PROVIDER_NAME`/`PROVIDER_LABEL` "dot", `NATIVE_FORK` false, a round brand path in `brands.tsx` with `--host-dot: var(--fg-primary)` (OpenAI is monochrome), usage/cost/skills/session tools: none.
- `src/shared/models.ts`: catalog entry `{id: 'dot', provider: 'dot', label: 'dot'}`, kept out of `PICKER_ORDER` and `PICKER_MORE`.
- Detection (`src/main/agents.ts`, `src/shared/agents.ts`): `dot` is never an installed agent and never a setup choice or default agent.
- `src/shared/dot.ts`: `DOT_ENABLED_KEY = 'dot.enabled'`, `DOT_UPDATES_KEY = 'dot.updates'`, `DotStatus = {state: 'off'|'looking'|'none'|'ready'|'error', name?, roomId?, color?, error?, live?: boolean}`, `dotWanted(setting, codexReady)`. Bridge `dot.status()`, `dot.refresh()`; change event `{kind: 'dot'}`.
- `src/main/providers/dot/types.ts`: the `DotApi` interface the adapter, service and sync code against (primary, room, messages, send, upload, inspect/respond elicitation, realtime URL, task).
- A stub adapter and source so the app runs with `dot` present and doing nothing. Typecheck and suite green.

## 1. Client and sync (main, `src/main/providers/dot/`)

- `auth.ts`: token through an ephemeral app-server (`openAppServer`, `getAuthStatus {includeToken, refreshToken}`), claims from the JWT payload, refresh once on 401. Tests: claims read; missing claim is an error naming it; 401 refreshes once then fails visibly.
- `client.ts`: `DotApi` over fetch, base URLs injectable, honest user agent, 30 s timeouts, JSON size cap, no redirects. Tests against the fake server: each endpoint's request shape and parse; 404 on primary reads as "no dot"; unknown shapes fail with the endpoint named.
- `mirror.ts`: the room's messages in `$ORBIT_HOME/dot/<room>.jsonl`, one line per message version, keyed by id. Tests: append, dedupe by id with the newest `updated_at`, read sorted by `created_at`.
- `sync.ts`: newest page on start, forward catch-up with `after`, backward backfill with `before` until an empty page, socket signals trigger polls, 60 s polling while the socket is down, typing state. Tests: a 70-message fake room fully mirrored; a socket wake fetches only new messages; socket loss switches to polling and reports `live: false`.
- `realtime.ts`: connect, subscribe, ping, reconnect with backoff; frame interpretation. Tests: frames for message add, update, typing, room change, read receipt; frames for other rooms ignored.

## 2. The dot as a session (main + renderer)

- `adapter.ts` (`ProviderAdapter`): `start` and `send` post into the room (uploading files first), `resume` attaches to the sync, `interrupt` returns the refusal "A dot can't be stopped from Orbit; use Pause in ChatGPT", `answer` responds to a confirmation (no retry), typing becomes `turn.started`/`turn.completed`, confirmation messages become `request.opened`/`request.closed`, `readHistory` reads the mirror.
- `source.ts`: `recordPath` is the mirror, `parseThread` maps owner messages to user items and the dot's to assistant items, attachments to file chips, confirmations to text, failures to notices. Tests with mirror fixtures.
- `src/main/sessions.ts`: a new session with provider `dot` continues the existing dot run when there is one (same room), else starts it and pins its card. Test: two starts give one run.
- `src/shared/pendingPrompt.ts` gets a dot branch; `PendingCard` offers Approve and Decline only for the dot. Composer hides Stop for the dot.
- Tests: `tests/main/providers/dot/*`, `tests/main/sessions.test.ts` (one run), `tests/shared/pendingPrompt.test.ts`, `tests/renderer/PendingCard.test.tsx`.

## 3. Service, settings, onboarding, picker

- `src/main/dot/service.ts`: on launch, on Codex sign-in changes and on `dot.enabled` changes: decide wanted, look up the dot, start or stop the sync, broadcast status. Unset plus found stays unset (reads as on). Tests: each state transition, errors kept with their reason.
- Settings: new **Experimental** section (`SettingsPage.tsx` `SECTIONS`, `tests/renderer/settingsPage.ts`) with the dot switch, the dot's state line and error, and the updates switch.
- Setup (`SetupPage.tsx`): choosing ChatGPT shows "Do you already have a ChatGPT dot?" Yes/No; Continue writes `dot.enabled`.
- Picker (`ModelPicker.tsx`): when ready, a top row labelled with the dot's name and its mark; when in error, the row shows "Unavailable" and is disabled.
- Tests: `tests/renderer/ModelPicker.test.tsx`, `tests/renderer/SetupPage.test.tsx`, an Experimental settings test, fixture preview entries.

## 4. Tasks and Agents

- Task ids on dot messages become `BackgroundJob`s on the dot's row, status from the task endpoint, refreshed while not terminal.
- A local Codex thread whose id is one of those tasks gets the dot run as its parent, so it folds under the dot (cross-provider parent).
- A `dot` standing source in Agents: working, needs you, or idle, linking to the dot's session.
- Tests: job mapping and status refresh, parent resolution across providers, standing source states.

## 5. Updates to the dot (slice 2)

- `src/main/dot/updates.ts`: watch board rows for sessions entering Needs you or marked done (never the dot's own), queue lines, post one batch after 10 quiet minutes, at most one per 30 minutes, titles only. Tests with a fake clock: batching, the 30-minute floor, the dot's own session excluded, off when `dot.updates` is off.

## 6. Docs and site

- `SupportedFeatures.tsx` and the generated block in `docs/site/features.html`; the connections list on `docs/site/index.html` gains chatgpt.com messaging, ws.chatgpt.com and codex-cloud-backend; `tests/docs/siteFacts.test.ts`; `docs/feasibility.md` Kora section; README feature line.

## 7. Gate and ship

Typecheck and full suite; the fixture preview screenshots (picker row, Experimental, setup question, dot thread, approval card); one real check against Chad's dot that reads only (open the thread, see history); /simplify, /codex-review, /code-review; ship.
