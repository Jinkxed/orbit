# Agents tab: design

Research and options: [2026-12-04-agents-view-exploration.md](2026-12-04-agents-view-exploration.md).

## Decisions (Chad, 2026-12-04)

1. **Approach A.** An Agents tab beside Board and For You. It covers standing agents (things that run on a schedule
   without him), cloud runs, and a live "Running now" rollup. Spawned children stay on their parent's card.
2. **Claude cloud routines are shown "as of" a time.** Opening the tab uses the latest RemoteTrigger results.
   Manual Refresh asks Claude Code for the current list through its MCP server with no borrowed login or model turn.
   A complete list reconciles deletions. Failed and incomplete lists keep the previous rows with a warning.
3. **Needs you, yes.** A scheduled run that waits on Chad shows on the Board in Needs you as its own session card.
   Finished scheduled runs stay hidden, as today.
4. **No new connectors.**

## What it is

The tab answers one question: what is running for Chad without him? It shows his standing agents and cloud runs
across providers, each with how fresh Orbit's knowledge of it is. It also rolls up what is working in the background
right now across all sessions.

The tab does not manage anything. Creating, editing, pausing and running schedules stay in the native apps, which
**Open** reaches.

## The record

Every row in Scheduled and In the cloud is one `StandingAgent`. The contract is in `src/shared/standing.ts`, and
the per-store reader interface is `StandingReader` in `src/main/standing/types.ts`.

- **What a record holds.** Each record has:
  - a stable `key` (`<source>:<id>`), the provider and the source;
  - the name;
  - the schedule as recorded, or null for a cloud run;
  - the on/off state, or null for a cloud run;
  - `state`: one of `scheduled`, `paused`, `running`, `needs-you`, `failed` or `done`;
  - the last run, the next run time, and up to 10 recent runs (each with an id, a time and a result);
  - whether it opens;
  - its freshness, either `live` or `as-of <time>`.
- **How it opens.** The renderer never holds a link. `standing.open(key, runId?)` asks main, and main builds the link
  from what the store holds now. A Claude desktop run opens in the desktop app, a Codex run opens in the Codex app,
  and a cloud run or routine opens on the web.
- **When a store can't be read.** If a store exists but can't be read, or its shape changed, its reader throws. The
  list then carries `{ source, message }` instead of rows, and the section shows "Couldn't read <source>: <why>" rather
  than going quiet. A store that doesn't exist (the provider isn't installed, or nothing is scheduled) is not a
  problem; it adds nothing.
- **No provider branching.** Nothing in the tab branches on provider. Each reader is the only code that knows its
  store.

## Sources

| Source | Reads | Freshness | Runs |
|---|---|---|---|
| `claude-desktop` | `scheduled-tasks.json` in each `claude-code-sessions/<acct>/<org>/` folder (already watched), plus the desktop metadata of run sessions tagged `scheduledTaskId` | live | the run sessions (desktop metadata `scheduledTaskId`): needs-you from the app's waiting flag; each opens in the desktop app |
| `claude-cloud` | RemoteTrigger results (`list`, `create`, `update`) from manual refresh and the session scan; the newest per trigger id wins | as of the result's time | `last_run` only; `list_runs` results add web URLs when seen |
| `codex-app` | `~/.codex/sqlite/codex.db` tables `automations` and `automation_runs`, opened read-only, one narrow query; watched through the db and `-wal` files, debounced | live | `automation_runs`; each opens `codex://threads/<id>` |
| `codex-cloud` | `codex cloud list --json`, run once each time the tab opens (and on a manual refresh), from a temp folder, with the ChatGPT-bundled binary Orbit already resolves | as of the fetch | the task itself |

`schedule` is shown in words: "Weekdays 6:30" for a cron or rrule Orbit understands, else the raw expression.

## The tab

- **Placement.** A new top-level view `{ kind: 'agents' }` in the tab strip and rail, next to For You. It never hides,
  so tab positions stay stable. Each section hides when it is empty. When all three are empty, the view shows one
  line saying nothing is scheduled or running.
- **Scheduled.** Rows sorted by needs-you, then failed, then next run. Each row shows:
  - the brand mark and name;
  - the schedule in words;
  - On or Paused;
  - the last run's time and result;
  - the next run, or "as of 2h ago";
  - **Open**.

  Clicking a row expands its recent runs, and each run opens in its app. A run that waits on Chad is also a card on
  the Board, where Orbit's own thread view reaches it.
- **In the cloud.** Codex Cloud tasks, newest first, shown the same way.
- **Running now.** Derived in the renderer from the Board rows it already holds: every background job on every
  session (agents, shells, loops and, with the parity fixes, workflows and Codex sub-agents). Each row names the job
  and its session, and **Go to session** opens the session. No new data path.

## Board rule (decision 3)

A Claude session that is a scheduled task's run is excluded only while the desktop app's metadata does not say it
waits on Chad (`AppState.awaitingPerson`, the same flag the Board already reads). While it waits, it is listed and
stored, and it shows as a session card in Needs you.

- **Two cases the scan must cover.** It runs on every scan:
  - A waiting run is listed even when its transcript has not moved past the listing cursor, because the app can flag
    it after the last transcript write.
  - The archived check drops its row once it stops waiting.
- **What does not change.** A run Chad dismissed stays dismissed.

## Parity fixes on cards

1. **Claude dynamic workflows** become a background job kind `workflow`. A job opens with the Workflow tool's launch
   result. Its activity is the latest step of whichever of its agents wrote last
   (`subagents/workflows/<run>/agent-*.jsonl`). It ends on the task notification, as other background jobs do. Most
   `workflows/wf_*.json` state files never get a final status, so they are not used.
2. **Codex `thread_spawn` sub-agents** become `agent` jobs on the parent's card while they run. They are read from
   the rollouts Orbit already tails.

## Manual refresh

Refresh rechecks Claude desktop tasks and session metadata, Claude cloud routines, Codex automations and cloud tasks,
and the connected dot. It also reloads Orbit Managed agents and running work, preserving unsaved edits.
The routine lookup requests only `RemoteTrigger` with `action: list` in a temporary directory. Overlapping clicks
cancel the previous lookup. Background scans continue to collect run history.

## As built (2026-12-04)

- **Claude desktop tasks.**
  - A task can fire once (`fireAt`) instead of on a cron. It then has no schedule, and its next run is the fire time
    while that is still ahead.
  - `recordedSkips` and `recordedPlaceSkips` become skipped runs.
- **Codex automations.**
  - ACTIVE reads as on; PAUSED and DISABLED read as off; DELETED is left out.
  - A run that is IN_PROGRESS is running. PENDING_REVIEW, ACCEPTED and ARCHIVED read as ok. An unread result is
    ready to review, not waiting on Chad.
- **Codex Cloud.** The fetch stops when Orbit quits (`StandingReader.dispose`).
- **Claude cloud routines.**
  - Their reads ride the existing ticket scan.
  - The scan has a version (`RECORD_SCAN_VERSION`). When it rises, Claude records of sessions active in the last 30
    days are read again from their start, so routines already in them are found. Ticket states are kept by line time,
    so the re-read changes none of them.
- **Desktop archiving.** The desktop app archives scheduled runs about 48 hours after their last turn. A run still
  waiting then leaves the Board, because the app's own archive wins.

## Not in this version

- **Antigravity app automations:** the app is not installed, and the store is documented only.
- **Folding agy children:** Chad does not use agy outside Orbit.
- **Claude cloud sessions:** they cannot be listed without new auth.
- **Managed Agents, ChatGPT web tasks:** these need new connectors (decision 4).

## Tests

- Each source has fixture-store tests: a normal read, an empty store, a missing store, and a changed shape that yields
  `{ error }`.
- The `claude-cloud` find has a test that the newest result per trigger wins.
- The Board rule has watcher tests: a waiting scheduled run shows in Needs you, then leaves once it stops waiting.
- The workflow job has tests for opening, progress and ending.
- The Codex sub-agent job has tests that it shows while running and is gone when done.
- The view has a renderer fixture covering all three sections, checked by screenshot.
