# Claude Cowork support (TOOL-354)

**Status: superseded 2026-12-09. Cowork support is removed from Orbit.** Since Oct 6 2026 new Cowork tasks run in
Anthropic's cloud and leave nothing on the Mac; the CLI's teleport returns not found for Cowork tasks; the Compliance
API was ruled out by Chad. Orbit's Claude support is Claude Code (the CLI and the Claude desktop app's Claude Code
sessions). The rest of this spec is kept as history.

Chad, 2026-12-08: many people use Claude Cowork and nothing else, so Orbit supports Cowork users. This reverses
TOOL-303 for Cowork only; ChatGPT chat and Claude chat stay unsupported. Orbit cannot drive Cowork itself (it runs
inside the Claude app's VM, with no CLI or API). It shows Cowork work, carries it into Claude Code, and makes Claude Code
easy to get. Cowork-style sessions run exactly like Claude Code sessions: no sandbox.

## What Cowork leaves on disk (Claude.app 2.1.335, measured 2026-12-08)

Root: `~/Library/Application Support/Claude/local-agent-mode-sessions` (`coworkSessionsDir`, src/main/cowork/paths.ts).

- `<acct>/<org>/local_<id>.json`: one per session. Fields used: `sessionId` (`local_<id>`), `cliSessionId`, `title`,
  `model`, `createdAt`, `lastActivityAt` (epoch ms), `isArchived`, `userSelectedFolders` (host paths), `vmProcessName`,
  `cwd` (`/sessions/<vm>`), `scheduledTaskId`, `sessionType` (`'scheduled'` for task runs).
- `<acct>/<org>/<session folder>/.claude/projects/-sessions-<vm>/<cliSessionId>.jsonl`: the transcript, a standard
  Claude Code transcript with `entrypoint: 'local-agent'` and `cwd: /sessions/<vm>`. The session folder is `local_<id>`
  for sessions made before late 2026; the Claude app (18.35363) names every new one by its uuid's first 8 hex digits
  (`<acct>/<org>/a1b2c3d4/`) and keeps reading `local_<id>` where that exists. Agent sessions (`sessionType: 'agent'`)
  sit one folder down: `<acct>/<org>/agent/local_<id>.json` and `<acct>/<org>/agent/<session folder>/`.
- In the VM, `/sessions/<vm>/mnt/<basename of a selected folder>` is that folder; `/sessions/<vm>/mnt/outputs`,
  `/mnt/uploads`, `/mnt/.claude` are `local_<id>/outputs`, `/uploads`, `/.claude` on the host.
- `<acct>/<org>/scheduled-tasks.json`: `[{id, cronExpression, enabled, filePath, createdAt, lastRunAt, userSelectedFolders, ...}]`,
  the same schema as the desktop app's Claude Code `claude-code-sessions/<acct>/<org>/scheduled-tasks.json` (which adds
  `displayName`, `cwd`, `permissionMode`). `filePath` is a `SKILL.md` under `~/Documents/Claude/Scheduled/<id>/`; Claude
  Code's live under `~/.claude/scheduled-tasks/<id>/`.
- `<acct>/<org>/cowork_plugins/installed_plugins.json` (v2) and `known_marketplaces.json`: the same formats as
  `~/.claude/plugins`.

Spike (2026-12-08): a Cowork transcript copied into `~/.claude/projects/<encoded folder>/` with `/sessions/<vm>` paths
rewritten resumed with `claude -p --resume` in Orbit's stream-json mode and answered from its Cowork history.

## 1. Cowork on the Board and in the Agents tab (read-only)

- `claudeSource` (src/main/outside/sources/claude.ts) also lists Cowork sessions: one row per Cowork record whose
  transcript exists, read from the Cowork transcript path (never copied). Every source stays one per provider; Cowork
  rows are `provider: 'claude'`.
- A Cowork row: `startedIn: 'cowork'` (new `StartedIn` value; `OUTSIDE_PLACE.cowork = 'Cowork'`), `desktopSessionId:
  local_<id>`, folder = first `userSelectedFolders` entry or none, title, archived, scheduled runs quiet (as desktop
  scheduled runs are), open link `coworkLink(id)`. The thread view reads its transcript in place.
- Cowork metadata is kept apart from the desktop app's Claude Code metadata (its own map, tagged by surface), so task ids
  and session ids never collide between the two.
- Agents tab: a `claude-cowork` standing source, the `claude-desktop` reader parameterized by folder, link
  (`COWORK_TASKS_LINK`) and app state. Runs come from Cowork records with `scheduledTaskId`.

## 2. Continue in Orbit

Replying to a Cowork card continues it in Orbit as a Claude Code session. Before filing it, Orbit converts it:

- Target folder: the first selected folder when there is one, else a new Scratch folder (`newScratchFolder`).
- A new session id (uuid). Every transcript line is copied with `sessionId` set to it, `entrypoint` set to `cli`, and
  every string rewritten: `/sessions/<vm>/mnt/<basename>` to the selected folder with that basename,
  `/sessions/<vm>/mnt/<name>` to `local_<id>/<name>` when that exists on the host, and the remaining `/sessions/<vm>` to
  the target folder. Written to `~/.claude/projects/<encoded target>/<new id>.jsonl` (encoding: every non-alphanumeric
  character becomes `-`, as Claude Code names project folders).
- The run is filed with that id and folder, then continued (`claude --resume <new id>` in the target). The Cowork
  original is never written. Converting the same Cowork session again files the existing run (the row is filed).
- The reply notice on a Cowork card says that replying continues it in Orbit, and in which folder.

## 3. Bring my Cowork setup

Shown when Cowork data is found, in onboarding and in Settings > Providers.

- Plugins: each Cowork marketplace is added to Claude Code (`claude plugin marketplace add <source> --json`), then each
  plugin installed (`claude plugin install <name>@<marketplace> -s user -y --json`), run from Orbit's own process. A
  marketplace whose source is a local folder inside the Claude app's data (uploaded plugins) is copied into Orbit's data
  folder first and added from there. Each result (installed, already installed, failed with its message) is shown.
- Scheduled tasks: moved to Claude Code's scheduler. For each Cowork task not already in Claude Code's file: its
  `SKILL.md` copied to `~/.claude/scheduled-tasks/<id>/SKILL.md`, an entry added to the desktop app's Claude Code
  `scheduled-tasks.json` (same id, cron, enabled; `cwd` = first selected folder, else a new Scratch folder;
  `permissionMode: 'auto'`), then the Cowork task set to `enabled: false` so it never runs twice. Refused while the
  Claude app is running (it rewrites these files from memory), with "Quit the Claude app to move scheduled tasks".
  Writes are atomic (fsAtomic).

## 4. Start without a repo

Scratch already exists and needs no git. A fresh install with no recent folder starts in Scratch instead of blocking on
"Choose a folder to start in".

## 5. Install the agent CLIs

Onboarding shows each agent (Claude Code, Codex, Gemini) as found or not, with an Install button that installs it from
Orbit, and Sign in where the CLI needs it. Settings > Providers shows the same rows. Setup shows on first run whenever no
preferred agent is stored, including when exactly one agent is installed.

- Claude Code: `curl -fsSL https://claude.ai/install.sh | bash` (lands in `~/.local/bin/claude`). Sign in: `claude auth
  login` (opens the browser); status from `claude auth status --json`.
- Gemini: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (`~/.local/bin/agy`).
- Codex: Orbit runs the Codex CLI bundled in the ChatGPT app (codex/binary.ts), so Install installs the ChatGPT app:
  download its dmg, attach it, copy `ChatGPT.app` into `/Applications`, detach. Sign-in is the app's.
- Installs run through the login shell from Orbit's process, output kept; a failure shows its output. After an install,
  Orbit re-reads the terminal environment, adds `~/.local/bin` to its own PATH when missing (the Claude installer
  does not edit shell profiles), and detects again.

Out of scope: driving Cowork sessions in place, Cowork projects/spaces and memory, ChatGPT chat, Claude chat.
