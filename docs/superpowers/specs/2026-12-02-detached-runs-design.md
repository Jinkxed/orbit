# Detached runs: turns survive Orbit quitting

Chad, 2026-12-02: closing Orbit with sessions running must not interrupt them, and Orbit should pick up where each
running session is when it opens again. Decisions taken the same day: per-run keeper for Claude plus Codex's own
app-server on a private socket (1A), a macOS notification when a turn asks for approval while Orbit is closed (2A),
and Cmd+Q quits at once with turns continuing, the quit guard kept only for what still dies with Orbit (3A). This
reverses the core ruling "no CLI outlives Orbit" (`2026-11-25-orbit-core-rulings.md`).

## What changes for Chad

- Cmd+Q, a crash, or a rebuild of Orbit leaves every Claude and Codex turn Orbit started running.
- Opening Orbit again shows those runs where they are: still working, finished with their answer stored as a normal
  message, or waiting on an approval he can answer.
- A turn that asks for approval or a question while Orbit is closed posts a macOS notification ("Orbit: <run title>
  needs you"). The turn waits; nothing is auto-answered.
- Cmd+Q asks first only when a For You batch or a `!` shell command is running (those still end with Orbit).
- "Interrupted when Orbit closed" now appears only when a run's process really died (machine restart, keeper killed),
  with the existing recovery from the provider record.

## Claude: the keeper

A keeper is a small detached process, one per Claude child, started by the adapter instead of spawning `claude`
directly. It owns the child's pipes, so the child outlives Orbit. It is a keeper mode of Orbit's own code
(`src/main/keeper/mode.ts`, Chad 2026-12-03), spawned `detached: true`, unref'd, with cwd `/` (a keeper must never pin a
worktree; the child itself gets the run's folder):

- Launch, packaged: the keeper bundle nested in Orbit.app, `Contents/Frameworks/Orbit Keeper Helper.app` (bundle id
  `com.jinkxed.orbit.keeper`, `LSBackgroundOnly`, no URL scheme), run by its executable directly, never through
  LaunchServices, with `--orbit-keeper claude <keeper folder>`; the Codex watcher is `--orbit-keeper codex-watch`. Each
  gets its config on stdin. Chad's
  decision 2a, 2026-12-03: a keeper running as Orbit's own executable is an instance of Orbit to LaunchServices, so
  opening Orbit or an orbit:// link while a run was kept only activated the windowless keeper, and Squirrel's ShipIt
  waited on it, stalling "Restart to update" (docs/feasibility.md, "keepers and LaunchServices").
- The keeper bundle is made at packaging time by `scripts/after-pack.mjs` (electron-builder's `afterPack`, before it
  signs, so electron-builder signs it with Orbit's identity, hardened runtime and entitlements like Electron's own
  helpers). It holds a copy of Orbit's main executable with its rpath pointed at Orbit's Frameworks folder. Its name
  ends in " Helper", which makes Electron take Orbit.app (five folders up) as its app: Orbit's Electron Framework, so
  Orbit's fuses, and Orbit's `app.asar`, checked against Orbit's `ElectronAsarIntegrity`, so only Orbit's signed,
  integrity-checked code runs in it. Its Info.plist takes Orbit's versions, system floor and privacy usage strings.
- Launch, unpackaged (a dev launch, or the built app acceptance runs), dev only: Orbit's Electron binary with the app's
  folder (`app.getAppPath()`) first. The app sets the launch at startup (`setKeeperLaunch`); a process that set none
  (unit and live tests) runs `keeper.ts` from source under Node.
- Trust (Chad's decision 3a, 2026-12-03; `src/main/keeper/trust.ts`). A keeper runs code as Orbit, so it acts only for
  Orbit:
  - Before anything else it checks its parent: alive, not launchd (pid 1), and running Orbit's executable as the kernel
    reports it (`lsof`'s text entry, not `ps`, whose command is argv[0] and so whatever the starter chose). Packaged,
    that is the main executable of the Orbit the keeper bundle is nested in, and a keeper refuses to run from anything
    but the keeper bundle (Orbit's own executable included); unpackaged, the keeper's own binary. Otherwise it exits 1,
    logging why. A keeper whose Orbit quit before the check refuses too. Each lsof read is killed after 4 s, and a read
    that gives nothing (a timeout under load) is tried once more while the parent lives, so the whole check is at most
    8 s. With its boot (2 s allowed) and its config read (5 s at most), a new keeper answers within 15 s
    (`KEEPER_ANSWER_MS`): Orbit waits that long for a claude keeper's hello and for the watcher's record, and a quit's
    wait for its keepers holds it (below).
  - Each keeper tells Orbit it passed: a claude keeper by its socket's hello, the Codex watcher by writing its own record
    (`codex-watcher.json`: pid, and its start time and command line as `ps` has them), which it does only after the
    check. Orbit's `startCodexWatcher` resolves once that record names the watcher it spawned, and rejects when the
    watcher exits first (it refused) or has not recorded itself in time.
  - A keeper reads its config only from its stdin: a pipe only Orbit and the keeper hold, which Orbit writes once and
    closes as it spawns it (`spawnDetached`'s `input`), at most 64 KiB, ended within 5 s of the read. Nothing a keeper
    acts on is in a file, so no other process of this user can change it between Orbit's write and the keeper's read,
    and the run's title is never on a command line or on disk. A claude keeper's command line names its folder
    (`$ORBIT_HOME/keepers/<runId>/<gen>`, so `ps` tells keepers apart and Chromium gets its profile folder first); the
    config must be for that run and generation. Orbit also writes `child.json` (0600) there, the child's typed fields,
    for its own later reads (the speed a reattached child launched at); the keeper never reads it.
  - The watcher's config carries the run titles Orbit knows at its start. Titles of turns that start later go in the
    titles file (`codex-watch-titles.json`), which the watcher reads when a notification is due, only as a 0600 regular
    file of this user's opened without following a symlink, and ignores (logs) otherwise: it changes only a
    notification's text, never what the watcher runs. The watcher never writes or removes the file. Orbit keeps it
    pruned: each write holds only the titles of the threads busy or starting then, so it never grows.
  - Titles are cut to 200 characters (`clipTitle`) for a claude keeper's config, the watcher's config and the titles
    file. Orbit checks each config's size against the 64 KiB a keeper reads before it spawns one, and a config over it
    fails at once with the size and the limit, starting nothing.
  - The keeper builds the child's command line itself. The config carries `bin` (the claude CLI Orbit resolved, which
    must be an absolute path to an executable; its name does not matter, so a wrapper set as `ORBIT_CLAUDE_BIN` works:
    the config comes only over Orbit's own pipe after the launcher check, so a name would add nothing) and the run's
    typed fields (`child`: model, effort, fast, permission profile, fork source, tools, resume), checked one by one,
    and no field it does not know. The args come from the adapter's own `buildClaudeArgs`
    (`src/main/providers/claude/args.ts`), never from the config.
  - One rule for the values, in `buildClaudeArgs` for every claude child (plain or kept) and in the keeper's check
    (`argsRefusal`): each is an argv value after its flag, so none may start with `-`, where the CLI could read it as a
    flag; the session and a fork's source are session ids (`SESSION_ID_RE`: letters, digits and dashes, UUID or not,
    so a fork of a non-UUID session runs under a keeper as it does without), a fork's source other than the session;
    model and effort any non-empty text with no NUL or line break.
  - One check in Orbit and the keeper: `spawnKept` checks the config it sends with the keeper's own check
    (`claudeConfigRefusal`, which uses `keptChildRefusal` and `claudeBinRefusal`), so a run the keeper would refuse
    fails at its start in Orbit with the reason (for example "Cannot fork Claude session ..."), before a keeper starts.
    `resolveClaudeBin` applies the same binary rule to `ORBIT_CLAUDE_BIN`.
  - The keeper bundle loads Orbit's `app.asar` only under Orbit's `ElectronAsarIntegrity`: the packaged check changes
    a copy's hash and asserts the keeper bundle then runs none of Orbit's code, with positive evidence that the
    integrity check stopped it (Electron's "Integrity check failed" or its SIGTRAP); a timeout or a silent exit fails
    the check.
- Not `ELECTRON_RUN_AS_NODE`: the packaged app's fuses (`electron-builder.yml`) turn `runAsNode` off on purpose and stay
  as they are. Sessions inherit Orbit's macOS privacy grants (microphone, folders), so nothing but Orbit may run code as
  Orbit, and a keeper is Orbit.
- The main entry (`src/main/index.ts`) decides first: a keeper command line runs only that keeper (no single-instance
  lock, so a running Orbit never hears of it, and no window, database, updater, deep links or environment read),
  background only (activation policy `prohibited`: no Dock icon, menu bar or activation), and exits with the keeper's
  code. Any other loads the app (`src/main/app.ts`). `keeper.ts` and
  `codexWatch.ts` stay Electron-free.
- Electron for a keeper: the GPU and the network service in its own process (`--in-process-gpu`, `--disable-gpu`,
  `NetworkServiceInProcess2`, plus `--disable-software-rasterizer` and `--disable-gpu-shader-disk-cache`), and a Chromium profile of its own, never Orbit's (two processes on one profile corrupt
  it, and Chromium writes a GPU cache even in a process that never draws): a claude keeper's in its folder
  (`chromium/`), the watcher's at `$ORBIT_HOME/codex-watcher-chromium`. Measured 2026-12-03 on the packaged app: one
  process of about 127.5 MB resident (129 MB before the last two switches), against 233 MB with its two helper
  processes and 71 MB for the old Node launch.
- `pnpm package:local && pnpm keeper:packaged-check` checks it in a re-identified temp copy of the packaged app: the
  app and keeper bundle verify, the fuse holds, keepers started by anything but Orbit refuse, keepers started from
  Orbit's executable path run as the keeper bundle (background only, never listed under Orbit's id), opening the app
  or a link of its scheme starts the app while they run, a claude keeper round-trips a fake turn, the watcher starts
  and stops, nothing is left running, and the memory of each.

Files, per run, under `$ORBIT_HOME/keepers/<runId>/`: `meta.json` (keeper pid, child pid, run id, session id, started
at, protocol), `buffer.jsonl` (stdout lines not yet acked by a client), `stderr.log`, `state.json` (the adapter's
opaque session state), and `exit.json` (`{ code, signal, at }`) once the child exits. The socket is
`$ORBIT_HOME/run/k-<runId first 12>.sock`, beside the approval socket; a path over 104 bytes throws.

Protocol, newline-delimited JSON envelopes:

- Keeper to client, on connect: `{t:'hello', protocol, childPid, busy, state, exited}` (`state` is the last blob the
  client stored; `exited` is null or `{code, signal, at}`), then every unacked line as `{t:'out', n, line}` in order,
  then live `{t:'out', n, line}`, `{t:'err', text}`, and `{t:'exit', code, signal}`. `n` numbers stdout lines from 1.
- Client to keeper: `{t:'in', line}`, `{t:'end'}`, `{t:'kill', signal}`, `{t:'ack', n}` (every line up to `n` is
  handled and may leave `buffer.jsonl`), `{t:'state', state}` (persisted to `state.json`, returned in the next hello).
- One client at a time: a second connection while one is attached is refused (no single-instance lock exists, so a
  dev build must not steal a live client's keeper). A protocol mismatch on hello makes the client treat the run as not
  reattachable.
- The client acks a line after the adapter has handled it (the supervisor persists events synchronously in the same
  turn). Unacked lines replay on the next hello, so a crash loses nothing; a line handled but not yet acked replays
  once, which the adapter and `openPending` tolerate (open requests dedupe by id; the adapter drops `n` at or below its
  last acked line).
- The keeper tracks `busy` (a user message written, no `result` since). Open `can_use_tool` requests are simply unacked
  or re-sent lines, so no separate request list is kept: the keeper re-sends the raw lines of requests with no
  `control_response` written yet in the hello stream.
- With no client attached: a new `can_use_tool` request posts a notification through `osascript`; a finished turn with
  no background jobs (read with `pendingClaudeJobs`, rechecked every `JOBS_CHECK_MS`) ends the child's stdin at once,
  since nothing can send to it while Orbit is closed and a lingering child would collide with a terminal `--resume`.
- When the child exits the keeper writes `exit.json`, sends `exit` to an attached client, and exits. With no client it
  exits too; `buffer.jsonl`, `state.json` and `exit.json` stay for Orbit to replay.

Adapter side: a keeper-backed `ChildLike` (stdin, stdout, stderr over the socket, `close` on `exit`, `kill` sent as a
message, `pid` = the child pid). The adapter stores `{heldText, dropping, speedNotice}` with `{t:'state'}` whenever
they change. `dispose()` on quit stops idle children as today and detaches only children that are busy, have an open
request, or have background jobs running. `reattach(cfg)` connects to a live keeper, or replays a dead keeper's files;
it restores the session from hello (busy, state), feeds replayed lines through the normal stdout handler, and seeds
`released` from `exit.json.at` so `orbitHold` never reads Orbit's own post-quit writes as continued elsewhere. At
launch Orbit reattaches every folder in `keepers/`, not only active runs, and removes a folder once its child has exited
and every line is acked.

## Codex: Orbit's own app-server on a socket

Orbit runs one `codex app-server --listen unix://$ORBIT_HOME/run/codex.sock` (same flags as today) detached with cwd
`/`, recorded in `$ORBIT_HOME/codex-server.json` (`pid`, `sock`, `version`, `args`). At connect Orbit reuses it when the
pid is alive, the socket answers, and the version and args match. On a mismatch it restarts the server only when
`thread/loaded/list` shows no thread with an active turn; otherwise it surfaces an error naming the mismatch. The
transport is WebSocket over the unix socket (`ws` package), wrapped as line streams so `JsonRpcClient` is unchanged.
Never a private stdio app-server against the same threads: one app-server owns a thread at a time. A server that
cannot start or connect fails the run with that error; Orbit never falls back to stdio.

Probed facts this relies on (codex-cli 0.163.0, 2026-12-02): a socket client disconnecting leaves turns running; a
client that reconnects and calls `thread/resume` on a running thread rejoins it; pending approvals replay to a
reconnecting client; a second app-server process cannot take a thread with an active writer. Task 2 re-probes these
plus what `thread/resume` returns with turns included, and how replayed approval request ids look, before building.

Reattach resumes with turns included (today's `resumeThread` excludes them). The items of the run's latest turns that
Orbit has not stored yet are emitted as ordinary events, ending with `turn.completed` when the turn already ended, so a
turn that finished while Orbit was closed lands with its final message. Approval request ids must stay stable across
reconnects: today they carry a per-connection tag, so a replayed approval would open a second card; reattach either
keys them by thread and item or expires the run's open requests before the replay.

`dispose()` on quit stops live voice explicitly, then closes the connection. If no Orbit Codex turn is active it stops
the server (SIGTERM drains gracefully in listener mode); otherwise it starts the keeper in Codex watch mode and leaves
the server running, waiting (within the quit's deadline) for the watcher to confirm it passed its launcher check; one
that does not is logged, and the server runs on for the next launch to take its turns back and watch them. The watcher
connects, resumes the active threads, posts a notification for each approval or question request, and once no watched
turn is active stops the server and exits. Orbit stops a running watcher (pidfile `$ORBIT_HOME/codex-watcher.json`,
which the watcher writes with its exact command line) before it connects at launch. The watcher is the same keeper
mode of Orbit's binary as a claude keeper (see the keeper's launch above).

## Launch: reattach before reconcile

`reconcileAfterRestart` first asks the run's adapter to reattach: Claude through its keeper folder, Codex through
`thread/resume` on the reused server. A reattached run keeps or reaches its real status through ordinary events (no
"Recovered" label). Only a run that cannot be reattached goes through today's reconcile from the provider record.
Reattach is bounded like the history read (10 s per run, in parallel).

## Quit

`before-quit` no longer counts Claude or Codex runs. For You stops its own runs before the adapters detach (its
batches still end with Orbit). The quit guard counts running For You batches, shell runs and active Gemini runs (Gemini
still dies with Orbit), with copy "N background tasks are still running" / "Quitting now stops them. Claude and Codex
sessions keep running.". `markQuit` stays: it bounds sessions with no keeper record. The core ruling and the comments
that assert no CLI outlives a quit are updated.

## Changes from review (2026-12-02)

The review rounds changed these details; the code is the reference.

- Keepers are per generation: `$ORBIT_HOME/keepers/<runId>/<gen>/` with socket `run/k-<hash of run and gen>.sock`, so a stop
  followed by a resume never meets the old keeper. The keeper's config travels on its stdin, not argv or a file, and
  logs name run ids, not titles. Keeper protocol is 2.
- Exactly-once replay: each generation's handled line cursor lives in `runs.keeper_lines` and the adapter's turn state
  in `runs.keeper_state`, written in the same SQLite transaction as the line's events (the turn state only when it
  changed; a line that stores no event and changes nothing writes nothing, since replaying it does nothing); replayed
  lines at or below the cursor are dropped. The keeper no longer stores adapter state.
- A request the provider asks again after an answer was lost reopens its row (never auto-answered). The keeper's hello
  lists requests the child still waits on, so an answer the child did receive is not shown again.
- A quit waits for every keeper this launch started to say hello (its launcher check passed and it listens) and for
  the first writes to reach it, up to the quit's own deadline (`QUIT_LET_GO_MS`, 16 s: the 15 s a new keeper may take
  to answer, `KEEPER_ANSWER_MS`, and a second for margins), less a 250 ms margin; a keeper that did not answer by then
  is marked undelivered and the next launch reconciles the run as delivery uncertain. A quit waits that long only for a
  keeper that has not answered. Claude lets go at once; Codex first waits for the launch's stop of the watcher a quit
  left (at most half the bound), then lets go by the same deadline. Codex's own waits at a quit (its connection, voice
  stops, the server check) still end within 5 s of its dispose (`CODEX_DISPOSE_MS`); its wait for a new watcher's
  confirmation runs to the quit's deadline. A live keeper that cannot be taken back
  keeps its run held by Orbit with an error naming the keeper pid. New starts and sends are refused while Orbit quits.
- A run another Orbit holds is refused a send, an interrupt or an answer (nothing changes; "try again once it lets
  go") unless a fresh check takes it back first, and is checked again every 15 s until taken back, replayed from its
  dead keeper, or settled from its record. A resume replays a dead keeper's generation before a new child starts, and
  a reattach handles an older generation's unhandled lines rather than discarding them, unless Orbit stopped that
  child itself (`released.json`, reason `stopped`; a quit that let go too early writes reason `undelivered`): only
  their messages and tool calls are stored, marked historical, never applied to the run's current turn, and each
  generation's handled line is kept in `runs.keeper_lines` until its folder goes. Busy is stored only once the keeper
  took the write in, so a crash before that reconciles as delivery uncertain; a write still in the socket's buffer at
  the detach deadline counts as undelivered.
- Codex: the watcher starts with each Codex turn, not only at quit, and notifies only while no presence file in
  `codex-orbits/` (one 0600 file per running Orbit process) names a live Orbit, so a crash still notifies. The server is stopped only when the server
  itself reports no busy thread; a resumed turn counts as answered only when its user message matches the run's last
  stored send; replayed turn ends carry `hadFinal` so a stored final answer still marks the run ready to review; the
  socket's real folder must be owned by the user with mode 0700.

## Out of scope

- Turn-end work (housekeeping, For You queue, board state) while Orbit is closed: it runs when Orbit next opens and
  ingests the turn.
- Click-through from the notification into the run (an `osascript` notification cannot carry a link).
- Moving the outside-session watcher, voice, or shell runs out of the Electron process.
