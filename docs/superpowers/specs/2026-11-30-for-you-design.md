# Orbit: For You (follow-ups) and session sources

Date: 2026-11-30. Owner: Chad. Status: draft for approval.
Builds on `docs/superpowers/specs/2026-11-25-orbit-design.md` and everything merged through 4f4d88a.

## 1. Intent

Work Chad means to come back to has nowhere to live. A session ends with "worth a separate PR" or "still needs a check on iOS", or he thinks "I need to follow up with Elvex", and nothing reminds him later. ChatGPT's dots show the shape he likes: something that keeps track of what needs attention without being asked.

For You is a new navigation tab that holds **follow-ups**: things Chad will likely come back to. Items arrive from two places: his Claude and Codex sessions, read by a dedicated For You agent session, and his own quick adds through a single **+** next to search. The For You session keeps the list clean (adds what turns imply, merges duplicates, closes what later turns show done) until Orbit has notifications.

Before it is built, the code that discovers and watches sessions started outside Orbit is folded into one module per provider (phase 0), the way running sessions already is, so For You and every later signal plug in once instead of as per-provider one-offs.

**It succeeds when** Chad opens For You after a day of sessions and finds the follow-ups those sessions left, plus the ones he typed, each linked to where it came from, with nothing stale or duplicated that he has to clean up himself.

## 2. Goals, non-goals, anti-goals

Goals:
- Phase 0: a `SessionSource` per provider; the watcher, listing, archive checks, app flags, folder watching and history reads go through it; no provider names in the watcher.
- For You tab with open follow-ups, each linked to its source session (opens in its app) or marked as Chad's own.
- One **+** next to search offering New goal and New todo; the separate "New goal" button goes.
- Manual todos with optional due date and optional goal.
- A persistent For You agent session fed batches of finished turns; it replies with list edits Orbit validates and applies. Its provider and model are preferences: Claude (default model Haiku 5.5) or ChatGPT Codex (default model GPT-6.1 Terra), so someone who works mostly in ChatGPT runs it there.
- A preference for how much it may do: **Edits the list** (default) or **Suggests only**.
- Chad can tell For You things in plain language from the tab ("remind me about Elvex Thursday").

Non-goals:
- Notifications, badges outside the app, scheduled pings. For You is the stopgap until those exist.
- ChatGPT chats and dots (Orbit covers Claude Code/Cowork and Codex only, Chad 2026-11-30).
- The pre-merge Cowork store (`local-agent-mode-sessions`, newest session 2026-09-17, outside the board's 30-day window). A source for it can be added later through the phase 0 interface.
- Syncing follow-ups to Linear, Google Tasks or anywhere else.
- Replacing Needs you. Needs you stays "a session is waiting on Chad right now"; a follow-up is "something to come back to".

Anti-goals (failure even if it works):
- For You fills up with the agents' own step lists or with Needs-you prompts restated as todos.
- A manual reminder Chad typed disappears because the agent decided it was done.
- An item appears with no way to see where it came from or to undo the agent's change.
- The For You session shows up on the board as an outside session, or as a goal run.
- Orbit writes into Claude's or Codex's stores to make any of this work.

## 3. What exists today (evidence)

- Running sessions are modular: one `ProviderAdapter` (`src/main/providers/types.ts`) with start, send, resume, interrupt, answer, stop, onEvent, readHistory; the supervisor drives both providers through it.
- Discovering outside sessions is not: `listClaudeSessions`, `listCodexSessions`, `readDesktopMetadata`, `listArchivedCodexIds` (`src/main/outside/list.ts`), per-provider deps and cursor caps in `src/main/outside/watcher.ts`, per-provider watched folders in `src/main/app.ts`, and provider branches in `src/main/outside/file.ts`.
- Turn-ending signals, measured on Chad's machine 2026-11-30 (read only):
  - Claude desktop's per-session metadata (`~/Library/Application Support/Claude/claude-code-sessions/**.json`) carries `postTurnSummary` `{status_category: completed | review_ready | blocked, needs_action, status_detail, summarizes_uuid}` and `turnWrapUp` `{description, needsUser}` for the latest turn. 42 recent sessions: 22 with a wrap-up description, `blocked` with a `needs_action` sentence on several. Orbit's `DesktopMeta` (`src/main/outside/list.ts`) does not parse these fields yet; phase 0 adds that.
  - Claude transcripts and Codex rollouts: the final assistant message of each completed turn (`ProviderHistoryTurn.assistantFinal`).
  - The agents' own plan tools (the desktop's update_plan, Codex plans) are step lists for the turn, not follow-ups; they are not an input.
- Cowork: since the desktop merged Cowork into its Code sessions, Cowork-style sessions are stored in `claude-code-sessions` with transcripts under `~/.claude/projects`, which Orbit already reads; scratch workspaces under `~/Library` are tracked already.
- Orbit already runs a per-turn model check for decisions on its own runs (`src/main/housekeeping/prompts.ts`, `HousekeeperJobs.onTurnEnded`).

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | One stateless model call per finished turn | Cheap, but cannot merge or close across sessions, which is the cleanup Chad wants |
| **B (chosen)** | A persistent For You session, resumed with batches of turn endings; it replies with list edits Orbit validates and applies | Cross-session judgment and a session Chad can talk to; needs an output contract and validation |
| C | B, with edits through an Orbit MCP tool server | More flexible later; a whole server to build now |

Chad chose B and the phase 0 refactor on 2026-11-30.

## 5. Phase 0: session sources

One interface per provider, in `src/main/outside/sources/` (`claude.ts`, `codex.ts`, `types.ts`), built from the code that exists now:

```ts
interface SessionSource {
  provider: Provider
  /** Sessions active at or after `since`; each carries `excluded` (the provider's own reason it is not Chad's, or null), plus archived and scheduled. */
  list(since: number, ctx: ScanContext): Promise<OutsideSession[]>
  /** The provider's cursor rule: the newest listed activity a cursor may take, given when the listing started. */
  cursorCap(listStart: number): number
  /** Folders whose writes mean this provider's sessions changed. */
  folders(): string[]
  /** Of these native refs (newest first), which are archived now; the source caps its own input. Optional. */
  archived?(refs: string[]): Promise<Set<string>>
  /** App-side per-session state (focus time, waiting on Chad, open link id, latest turn summary), read once per scan. Optional. */
  appState?(): Promise<Map<string, AppState>>
  /** The provider's record of one session, read only. */
  readHistory(nativeRef: string): Promise<ProviderHistory | null>
  /** How a tracked session opens in its app (url) and how to resume it in a terminal (resume); either may be null. */
  open(session: ExternalSession): { url: string | null; resume: string | null }
}
```

- `AppState` replaces `DesktopMeta` (one type) and adds the latest turn's summary fields (`summary: {category, needsAction, detail, turnRef} | null`, `wrapUp: string | null`) so phase 2 reads them without another branch.
- The watcher takes `sources: SessionSource[]` and loops; `scan(providers)` becomes `scan(sources)`. Folder watching comes from `source.folders()`. No `'claude'`/`'codex'` literals remain in `watcher.ts`, `observe.ts` or `file.ts`.
- `ScanContext` holds what a listing needs from the scan (today: the Claude desktop state read once per scan).
- `src/main/outside/list.ts` is absorbed into the sources: the per-provider listing, `readDesktopMetadata` (becoming Claude's `appState`), `listArchivedCodexIds` (Codex's `archived`), `INTERACTIVE_CODEX_SOURCES`, the per-provider cursor keys, and the provider branches of `openUrl` in `file.ts` (becoming `openTarget`) all move under `sources/`.
- **Done when** behavior is unchanged: the full suite passes untouched except for constructor wiring, the latency probe still reads under a second, and a grep for `'claude'` or `'codex'` literals in `src/main/outside/` outside `sources/` returns nothing.

## 6. Phase 1: follow-ups and the For You tab

### Data (SQLite, `schema.sql`; pre-launch, so tables are added in place)

- `todos`: `id`, `text`, `due_on` (date, nullable), `goal_id` (nullable), `origin` (`manual` | `session`), `source_provider`, `source_ref` (native ref, nullable), `source_turn` (turn key, nullable), `state` (`open` | `done` | `dismissed`), `created_by` (`chad` | `for_you`), `created_at`, `closed_at`, `closed_by` (`chad` | `for_you`, nullable), `deleted_at` (soft delete).
- `todo_suggestions`: see section 7, Modes.
- `todo_events`: append-only history of every change (`todo_id`, `kind`: added | edited | closed | reopened | merged | dismissed, `by`, `before` JSON, `after` JSON, `batch_id`, `at`). Undo replays the inverse of one event.
- IPC and bridge in the existing pattern: `todos.list`, `todos.create`, `todos.update`, `todos.close`, `todos.reopen`, `todos.undo(eventId)`; change events broadcast as `{ kind: 'todos' }`.

### Navigation

- A **For You** tab at the left of the strip, right after Board, in both layouts. It shows the count of open follow-ups due today or overdue, else nothing.
- The **New goal** button is replaced by one icon button (`Plus`, tooltip "New") placed next to search. Its menu: **New todo** (focuses quick add on For You), **New goal** (today's dialog).

### The tab

Rough shape (final look settled in the build against the board's existing cards, columns and tokens):

```
For You                                                     [Edits the list v]
 Due   o Follow up with Elvex                       Thu
       o Check the Vale dashboard on iOS           today  [A] Vale development
 Open  o Separate PR for the retry logic                  [O] Orbit pricing   by For You  (undo)
       o ...
 Suggested (Suggests only mode)  o Close "Draft RFP": done in Codex  [Accept] [Dismiss]
 Done this week (collapsed)
 [ Tell For You...                                                            ]
```

- Sections: **Due** (due today or overdue, oldest first), **Open** (newest first), **Suggested** (whenever it has items: every op in Suggests only mode, and in either mode For You's proposals to close a manual todo), **Done this week** (collapsed; reopen from there).
- A row: a check to close it, the text (edit in place), the due date (click it, or the quiet calendar mark when there is none, to set, change or clear it in the native date picker), the source when a session left it (host mark and session title; click opens the session in its app), a goal glyph when linked, and for an agent change a quiet "by For You" with undo. A follow-up Chad added names no source: its due date takes that slot (Chad, 2026-11-30).
- Quick add at the top (from **+** New todo or typing on the tab): text, optional due date, optional goal; Enter saves. No model call for a manual add.
- **Tell For You...** at the bottom sends a message to the For You session (phase 2); its one-line reply shows above the box until the next message.

## 7. Phase 2: the For You session

### What it is

- An agent session on the provider and model chosen in Settings (section 7, Settings). Orbit starts and resumes it by driving that provider's `ProviderAdapter` from a small `ForYouRunner` (its own synthetic run id and `onEvent` subscriber; not the supervisor, which is for goal runs), in `<ORBIT_HOME>/for-you/`. The runner only uses the adapter interface, so it has no provider branches; anything provider-specific sits in the adapters.
- It needs no tools and never writes or reaches out. `RunConfig` gains `tools: 'none'`, which each adapter maps to its own lockdown:
  - Claude: `--tools ""` (the CLI's flag that disables every tool).
  - Codex: the lockdown housekeeping already uses for Terra threads (`src/main/housekeeping/codex.ts`): read-only sandbox, approval policy never, web search off, the disabled feature set, the user's MCP servers off; but a normal thread, not an ephemeral one, so it can be resumed.
- Effort: the lowest the chosen model accepts (`low` for Claude through `--effort`; Codex's default for Terra); checked at build.
- Its system prompt and output contract live in `src/main/foryou/prompt.ts` and are the same for both providers.
- Recorded in its own table `for_you_session` (`provider`, `model`, `native_ref`, `started_at`), not in `runs`. Its record lands where that provider keeps sessions (`~/.claude/projects`, or Codex's sessions folder), so the watcher's exclusion set becomes `orbitNativeRefs` plus every `for_you_session.native_ref`; it never appears on the board.
- Rotation: once a day, between batches (never with one in flight), at the first batch after local midnight, and whenever the provider or model setting changes, Orbit starts a fresh session seeded with the current open list and the last 20 events. A retired Codex thread is archived (`thread/archive`) so it leaves the Codex app's list; a retired Claude session is left as is. The provider's own compaction covers growth within the day.

### Inputs

- A **turn ending** is queued when any tracked work finishes a turn as completed: outside sessions the board tracks, including ones marked done (a new turn brings them back anyway), and filed outside runs, from the watcher's observation pass when a history read shows a new completed turn; and Orbit's own runs, from `HousekeeperJobs.onTurnCompleted` (not `onTurnEnded`, which fires for every ending). Interrupted, failed and in-progress turns are not queued. The For You session's own turns are never queued.
- A **turn key** is the first 16 hex characters of SHA-256 over the turn's `endedAt` and `assistantFinal` (history turns have no id, and Codex times are whole seconds). Each session and run keeps a `followups_through` mark (the newest queued turn's key and `endedAt`); only completed turns after it are queued. The first time a session is seen, its completed turns that ended at or after the moment For You was first enabled (`foryou.enabled_at`) are queued and older ones are only marked (no backfill, and no lost first turns). While For You is off, marks keep advancing without queuing.
- Each queued item (`todo_inputs`: `id`, `provider`, `native_ref`, `turn_key`, `session_title`, `folder`, `goal_id`, `final_text` capped at 4,000 characters from the end, `app_summary` and `wrap_up` from `AppState` when present, `queued_at`, `consumed_at`) is unique on (`native_ref`, `turn_key`).
- No backfill: queuing starts from the moment For You is first enabled.

### Batching

- A batch is sent when at least one item is queued and either 10 are queued or 2 minutes have passed since the last batch; only while an Orbit window is open; one batch in flight at a time. Items are consumed only when the batch's reply is applied.
- A batch message holds the open list (id, text, due, origin, source) and the queued turn endings, as JSON.

### Output contract

The session replies with one JSON object (fenced or bare); anything else is a failed batch.

```json
{ "reply": "string or null",
  "ops": [
    { "op": "add", "text": "...", "kind": "yours|agent|check", "due": "YYYY-MM-DD or null", "from": "<todo_input id or null>" },
    { "op": "close", "id": "<todo id>", "why": "..." },
    { "op": "merge", "keep": "<todo id>", "drop": ["<todo id>"] },
    { "op": "edit", "id": "<todo id>", "text": "... or omitted", "due": "YYYY-MM-DD, null, or omitted", "kind": "yours|agent|check, or omitted" }
  ] }
```

- Validation: ids exist and are open; `add` text 1 to 200 characters; at most 20 ops per batch; an `add` whose text matches an open item (case and spacing folded) is dropped. Invalid ops are dropped and logged; valid ones in the same batch still apply.
- **Follow-up, not Needs you**: the prompt tells it to add only things Chad would come back to later (deferred work, separate PRs, checks of a change, people to follow up with), never the agent's own step list, and never a question the session is waiting on Chad for right now (that is Needs you on the board).
- **Manual todos are Chad's**: the session may edit text or due dates of manual todos only when Chad asks through Tell For You; it may never close, merge or dismiss them on its own. When it thinks one is done it proposes a close, shown as a suggestion in either mode.

### Settings

- Settings gains a **For You** group with three choices:
  - **Mode**: Off | Edits the list (default) | Suggests only. Off stops queuing and batching; the tab and manual todos still work.
  - **Provider**: Claude | ChatGPT (Codex). Default on first run: the provider of the housekeeping setting when it is on (Chad's is Terra, so ChatGPT), else Claude.
  - **Model**: the catalog models of the chosen provider (`MODEL_CATALOG`), defaulting to Haiku 5.5 for Claude and GPT-6.1 Terra for ChatGPT. Switching provider resets the model to that provider's default.
- Changing provider or model takes effect at the next batch, in a fresh session (Rotation above).

### Modes
- Edits the list: valid ops apply at once; each shows "by For You" with undo on the row, and every change is in `todo_events`.
- Suggests only: valid ops are stored in `todo_suggestions` (`id`, `op` JSON, `target_id` nullable, `batch_id`, `state`: pending | accepted | dismissed | stale, `created_at`) and shown in Suggested with Accept and Dismiss; nothing changes until Chad accepts. Accepting one whose target is no longer open marks it stale and shows "no longer applies".

### Talking to it

- Tell For You sends Chad's text plus the open list as a batch of its own (not waiting for the 2-minute window), never mixed with queued turn endings. Every op in the reply to a Tell batch counts as Chad's request: it applies in either mode, manual todos included. `reply` is shown.

### Failures

- A batch that times out (60 s), returns invalid JSON or errors leaves its items queued and retries on the next window; three failures in a row pause batching and show one line in the tab ("For You is paused: <reason>. Retry"). Nothing fails silently.
- If the session's record cannot be resumed, Orbit rotates to a new one seeded as above.

## 8. Testing and acceptance

- Phase 0: the existing outside, watcher, observe, file and list suites pass; new contract tests run each source through the same `SessionSource` test suite with fixture records.
- Phase 1: store tests (create, close, reopen, undo, soft delete), renderer tests for the tab sections, quick add, the **+** menu, the source link, and due ordering; fixture bridge support so the preview shows the tab.
- Phase 2: unit tests for queuing (dedupe, completed turns only, own session excluded), batching (10 items, 2 minutes, single flight, consume on apply), validation (every rule in 7, including manual-todo protection), both modes, undo, the failure pause; one live acceptance step per provider that runs a real batch (Haiku 5.5 on Claude, GPT-6.1 Terra on Codex) over two fixture turn endings in a temp ORBIT_HOME and asserts the ops parse and validate, the session has no tools, and the Codex thread is archived afterwards.
- Screenshots of the tab in the fixture preview before any claim; never of Chad's real sessions.

## 9. Decisions taken

- Follow-ups are "things to come back to", separate from Needs you (Chad, 2026-11-30).
- Sources: Claude Code/Cowork and Codex only (Chad, 2026-11-30).
- A persistent For You session, design B (Chad, 2026-11-30). Its provider and model are configurable, defaulting to Haiku 5.5 on Claude and GPT-6.1 Terra on ChatGPT (Chad, 2026-11-30).
- Its autonomy is a preference; default Edits the list (Chad asked for the preference; default is my recommendation).
- Phase 0 session-source refactor first (Chad, 2026-11-30).
- One **+** next to search replacing New goal (Chad, 2026-11-30).

## 10. Calls made in this spec (Chad to check)

- For You never closes, merges or dismisses a manual todo on its own; it proposes instead.
- The first-run provider follows the housekeeping setting (yours is Terra, so ChatGPT), else Claude.
- For You tab sits right after Board; its count shows only due or overdue items.
- Batch window 2 minutes or 10 items; daily rotation; turn text capped at 4,000 characters; no backfill.
- The For You session is not a goal run and never appears on the board.
- Sessions marked done still feed For You when they finish a new turn.
- A Tell For You message is its own batch, and everything in its reply counts as Chad's request.
- Turn identity is a hash of the turn's end time and final text, with a per-session high-water mark.

## 11. Left to the builder

- Exact file split inside `src/main/foryou/` and `src/renderer/foryou/`.
- Visual details within the board's existing tokens and rules (no left accent stripes, no grey fills, design-system components).
- How the queue hooks into `observe.ts` once phase 0 lands, as long as only new completed turns are queued.
