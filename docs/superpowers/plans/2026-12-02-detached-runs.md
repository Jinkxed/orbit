# Detached runs implementation plan

> For agentic workers: REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** Claude and Codex turns Orbit starts keep running when Orbit quits, crashes or is rebuilt, and Orbit reattaches
to them on launch. Spec: `docs/superpowers/specs/2026-12-02-detached-runs-design.md` (read it first). Ticket: TOOL-5.

**Worktree:** `.claude/worktrees/detached-runs`, branch `claude/detached-runs`. Every task works only here.
Verification floor per task: `pnpm typecheck` and the task's tests green; full `pnpm test` before the gate.

## Global constraints

- Everything in AGENTS.md binds. No em dashes anywhere. Comments in the repo's existing voice.
- No silent fallback: a keeper or Codex server that cannot start or connect fails the run with a clear error; never
  fall back to a stdio app-server.
- Never auto-answer or auto-resend. Close a child's stdin only where the spec says (stop, idle end, release, the
  keeper's detached turn-end rule).
- Kill only processes a test started (unique markers, recorded pids). Never `pkill -f` a generic pattern.
- Sockets live under `$ORBIT_HOME/run/` (see `approvalSocketPath` in `src/main/paths.ts`); a path over 104 bytes
  throws. Tests use their own temp `ORBIT_HOME`, kept short (`/tmp/ob-<random>`).
- Keeper and watcher code imports no `electron`. Keepers and the server spawn with cwd `/`.

## Review focus

1. Output lost or duplicated across detach and reattach (numbered lines, ack after handling, replay of unacked lines,
   Codex items not yet stored).
2. A run that reads as finished, idle, or continued elsewhere when it is not (hold, released, ownPids after reattach).
3. A leaked process: a keeper, watcher or app-server that outlives its purpose.
4. A Codex thread owned by two app-servers, duplicate approval cards after a reconnect, or a silent stdio fallback.

---

### Task 1: Codex probes (gate for Tasks 3 and 6)

Live, scratch folder, `gpt-6.1-terra`, a server you start on a socket under a temp `ORBIT_HOME`; archive threads you
create; kill only the server you started. Record every result with commands and output in `docs/feasibility.md`,
section "Detached runs".

- [ ] `--listen unix://` handshake with the `ws` package (`ws+unix://`), `initialize`.
- [ ] Disconnect mid-turn, wait for the turn to end, reconnect: what `thread/resume` with turns included returns (turn
  status, items, final agent message), and whether the completed items are all present.
- [ ] Reconnect while the turn is still running: does `thread/resume` show the turn in progress and keep streaming.
- [ ] Approval: with a forced approval, client A sees the request; A disconnects; client B connects and resumes: is
  the request redelivered, and with what request id (same JSON-RPC id, or new).
- [ ] `thread/loaded/list` output while a turn is active vs idle.
- [ ] If any of approval redelivery or post-disconnect turn completion fails, stop and report to the lead.

### Task 2: Keeper process and keeper-backed child (no adapter changes)

**Files:** create `src/main/keeper/protocol.ts` (envelopes, `KEEPER_PROTOCOL = 1`, `keeperDir(runId)`,
`keeperSocket(runId)`), `src/main/keeper/keeper.ts` (process entry with modes `claude` and `codex-watch`; this task
builds `claude` only), `src/main/keeper/client.ts` (`spawnKept(...)`, `attachKept(runId)`, `readDeadKeeper(runId)`,
`listKeepers()`), `src/main/keeper/notify.ts` (`notify(title, body)` via `osascript`, injectable). Add the keeper as a
second main entry in `electron.vite.config.ts` (`out/main/keeper.js`). Tests `tests/main/keeper/keeper.test.ts` with a
fake child `tests/fixtures/keeper/fake-claude.mjs` (echoes stdin, emits a `can_use_tool` request on demand, emits
`result`, exits on stdin end).

- [ ] Failing tests: lines pass through numbered; acked lines leave the buffer, unacked lines replay in order on the
  next hello and nothing acked replays; a second client is refused while one is attached; `state` round-trips through
  hello; `busy` follows user message and `result`; a `can_use_tool` with no `control_response` yet is re-sent on hello;
  with no client a `can_use_tool` calls `notify` once; with no client a finished turn with no jobs ends stdin at once,
  and with jobs pending it waits (injectable jobs reader and check interval); child exit with a client sends `exit` and
  the keeper exits; with no client it exits and `readDeadKeeper` returns unacked lines, state and exit; `kill` reaches
  the child; the keeper survives its spawning process exiting; cwd of the keeper process is `/`.
- [ ] Implement, typecheck, tests. Commit `feat: run keeper for detached Claude children`.

### Task 3: Codex server on a socket and WebSocket transport (after Task 1)

**Files:** add deps `ws` and `@types/ws`. Create `src/main/providers/codex/server.ts` (`ensureCodexServer`,
`stopCodexServer`, record `$ORBIT_HOME/codex-server.json`, version from `codex --version`, detached spawn with cwd `/`,
output to `$ORBIT_HOME/codex-server.log`, restart on mismatch only when `thread/loaded/list` shows no active turn,
else error) and `src/main/providers/codex/wsLines.ts` (a `ws+unix://` socket as `{ stdout, stdin, close, closed }`
line streams for `JsonRpcClient`). Modify `codex/adapter.ts` `spawnConnection` to use them (the `spawn` seam stays
for tests). `dispose()` stops live voice first, then closes the connection; add `activeThreads(): string[]`.

- [ ] Failing tests: reuse when pid alive, socket answers, version and args match; restart on mismatch with no active
  turn; error on mismatch with an active turn; stale record starts fresh; `wsLines` round-trips and ends `stdout` on
  close; connect failure surfaces as an error.
- [ ] Implement, typecheck, tests, `pnpm test:live` for the codex live tests. Commit
  `feat: codex app-server on a private socket`.

### Task 4: Quit and the guard

**Files:** `src/main/quitGuard.ts` (spec copy), `src/main/index.ts` (guard counts `forYouRunner.activeCount()` +
`shellRuns.activeCount()` + active Gemini runs; For You stops its runs before the adapters detach),
`src/main/foryou/runner.ts` and `src/main/shell.ts` (`activeCount()`; For You `stopAll()`), `src/main/store/runs.ts`
(`drivenActiveCount(db, providers)` filtered by provider), tests for each.

- [ ] Failing tests, implement, typecheck, tests. Commit `feat: quit guard covers what still ends with orbit`.

### Task 5: Claude adapter through the keeper, with reattach (after Task 2)

**Files:** `src/main/providers/claude/adapter.ts`: default spawn is `spawnKept` (the `spawn` option stays for tests);
handled lines are acked; `{heldText, dropping, speedNotice}` sent as state when they change; `dispose()` stops idle
children and detaches busy ones, ones with an open request, and ones with jobs pending; `reattach(cfg)` returns
`'attached' | 'replayed' | 'none'` per the spec, seeding `released` from `exit.at`. `src/main/providers/types.ts`:
`reattach?` on `ProviderAdapter`. Tests `tests/main/providers/claude.keeper.test.ts` with the Task 2 fake child.

- [ ] Failing tests: start, detach, keep producing output, reattach, the run receives the rest exactly once and
  completes with the held final message; a line handled but not acked before a crash replays once without a duplicate
  event; an approval opened while detached is answerable after reattach; a keeper that finished while detached replays
  as `turn.completed` with the final message and `hold().goneAt` is the exit time; `ownPids` includes a reattached
  child; interrupt and stop work on a reattached run; dispose stops an idle child and detaches a busy one; a later send
  on a reattached idle-but-jobs-running run uses the kept child, not a second `--resume`.
- [ ] Implement, typecheck, tests. Commit `feat: claude runs survive orbit quitting`.

### Task 6: Codex reattach and watch mode (after Tasks 1 and 3)

**Files:** `codex/adapter.ts`: `reattach(cfg)` resumes with turns included, emits the items of the latest turn(s) not
yet stored as ordinary events (decide the dedupe key from Task 1's findings and the stored codex events; add an item
id to stored events if they lack one), restores the active turn, and keeps approval ids stable across reconnects (per
Task 1: stable key, or expire the run's open requests before replay). `src/main/keeper/keeper.ts` `codex-watch` mode
(pidfile, resume given threads, notify per approval or question, stop the server and exit when no watched turn is
active); `startCodexWatcher` / `stopCodexWatcher` beside `server.ts`.

- [ ] Failing tests (fake JSON-RPC server on a real unix socket): reattach after a turn completed while disconnected
  stores the final message and ends idle; reattach mid-turn keeps streaming; a replayed approval leaves one open card;
  watcher notifies once per request, stops the server and exits when turns end; `stopCodexWatcher` leaves the server.
- [ ] Implement, typecheck, tests. Commit `feat: codex runs survive orbit quitting`.

### Task 7: Launch reattach and quit wiring (after Tasks 4, 5, 6)

**Files:** `src/main/supervisor.ts` (`reconcileAfterRestart`: reattach each active run first, plus every keeper folder,
bounded by `HISTORY_READ_TIMEOUT_MS`, in parallel; reattached runs skip `reconcileOne`), `src/main/index.ts` (stop
the watcher before connecting at launch; at quit For You stops, then `claude.dispose()`, then `codex.dispose()` and
either `startCodexWatcher(active)` or `stopCodexServer()`), comment updates that still say no CLI outlives a quit
(supervisor.ts, index.ts), and a dated entry in `docs/superpowers/plans/2026-11-25-orbit-core-rulings.md` reversing
the ruling. Tests in `tests/main/restart.test.ts`.

- [ ] Failing tests: a reattached run stays active with no `interrupted` event and no `recovery.record`; a replayed
  run ends idle with its final message unlabeled; an idle keeper folder at launch is reattached or cleaned; a run that
  cannot reattach keeps today's behaviour (existing restart tests pass); a reattach timeout falls back to reconcile.
- [ ] Implement, typecheck, full `pnpm test`. Commit `feat: reattach running sessions at launch`.

### Task 8: Acceptance with real CLIs (after Task 7)

**Files:** `scripts/acceptance.ts` new step `17` ("runs survive quit"); its `closeApp` no longer needs the dialog stub
for Claude and Codex runs.

- [ ] Claude Haiku and Codex Terra each: a run whose tool sleeps about 30 s then writes a file; quit through the real
  path (no dialog); the CLI is still alive and the file appears; relaunch; the run shows the final answer, idle, no
  "Interrupted" or "Recovered" text.
- [ ] Approval while closed (`ORBIT_FORCE_PROMPTS=1`): quit while pending, the notification call is in the keeper or
  watcher log, relaunch, one approval card, answer it, the turn completes.
- [ ] Crash variant: SIGKILL Electron mid-turn, relaunch, same outcome.
- [ ] No process left behind (check recorded pids). Record results.
