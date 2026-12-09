# Slash commands and skills on every provider

Approved direction by Chad 2026-12-03 (TOOL-29). A project: a `/` menu in the composer, and every skill on the machine
usable in every session whatever its provider.

## Why

Chad keeps skills in each provider's own places (`~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`, a repo's
`.claude/skills` or `.agents/skills`) and builds new ones by asking whichever agent he is in. Today a skill made in
Claude is invisible to a Codex or Antigravity session, and Orbit's composer gives `/` no meaning at all (the Supported
features table lists slash commands as unsupported). He wants the provider he picks for a session to stop deciding
which of his skills he can use, and each provider's own commands (`/goal`, `/loop`, `/compact`) to work in Orbit.

## Decisions (Chad's)

1. Global skills come from where the providers put them by default, all of them, in every session. No Orbit-owned
   store, no sync step.
2. The working directory's skills count too: a repo's `.claude/skills` and `.agents/skills` work in every provider's
   session.
3. Skills only. Plugins stay native to their provider (a Claude plugin's skills still show in Claude sessions, because
   Claude reports them), and are not carried across.
4. No install or management UI. Skills are made by the providers, natively, in the working directory or globally.
5. Provider-specific commands (`/goal`, `/loop`, `/compact`, `/schedule` ...) are supported on the provider that has
   them, and only there.
6. Terminal-only built-ins are hidden. `/model` opens Orbit's model picker; `/clear` starts a new session.
7. Approach: native injection (below).
8. Codex turns Orbit does not start (turns toward a `/goal`, live-voice delegation) skip the roots lock and may see
   another live folder's repo skills. Accepted and documented; no app-server per folder.
9. `/loop` on Claude keeps the session's process alive while a loop is scheduled: the idle stop skips it, the card
   shows it is looping, and Stop ends the loop.

## Approaches

- **Native injection (chosen).** Orbit links the skills a provider does not read natively into a per-session folder
  and hands that folder to the CLI through the CLI's own mechanism, so every skill is native to it: the model can pick
  one by its description, and the CLI does its own argument handling. Cost: three injection paths.
- **Point at the file.** Native skills work natively; a foreign skill picked from the menu is sent as "Follow the
  skill at `<path>/SKILL.md`. Arguments: ...". One code path, nothing injected, but foreign skills only work when
  invoked by hand: the model never sees their descriptions. Rejected: it does not make a Claude skill a Codex skill.
- **One shared folder all three read.** None exists (Claude does not read `.agents/skills`), and writing into the
  providers' folders would change Chad's setup outside Orbit. Rejected.

## What the CLIs do (probed 2026-12-03)

Probed against claude 2.1.319, codex 0.173.0-alpha.4.1 (ChatGPT bundle) and agy 1.5.23, in temp folders, with test
skills that answer a fixed token.

| | Claude (`claude -p` stream-json) | Codex (`app-server`) | Antigravity (`agy acp`) |
|---|---|---|---|
| Reads natively | `~/.claude/skills`; `.claude/skills` from the folder up to the repo root | `~/.agents/skills`, `~/.codex/skills`; `.agents/skills` from the folder up to the repo root | `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`; `.agents/skills` from the folder up |
| Injection | `--add-dir <d>` loads `<d>/.claude/skills`; symlinked skill folders work | `skills/extraRoots/set`; symlinked skill folders work; roots apply from the next turn | `session/new.additionalDirectories` loads `<d>/.agents/skills`; **symlinks are ignored**, real folders (or hardlinked files) work |
| Lists commands | `initialize` response `commands` (name, description); `system/init` `terminal_slash_commands` names the terminal-only ones | `skills/list {cwds}` (name, description, canonical SKILL.md path); no built-in command list | `available_commands_update` (built-ins and skills) |
| `/name args` as text | expanded by the CLI | **not expanded**: reaches the model literally | expanded (the model reads the SKILL.md) |
| Other | | `extraRoots` is **one list for the whole server process**, last write wins. A `{type:'skill'}` input works only with the canonical SKILL.md path (realpath, under a registered root); a wrong path is silently ignored. `thread/goal/set`, `thread/compact/start`, `review/start` work | |

## Design

### Discovery (`src/main/skills/`)

- `discover(folder)` lists every skill on the machine that applies to a working folder: a skill is a directory
  holding `SKILL.md`; its name is the frontmatter `name` or the directory name, its description the frontmatter
  `description`. Sources, each tagged with the provider that reads it natively:
  - global: `~/.claude/skills` (Claude); `~/.agents/skills`, `~/.codex/skills` (Codex); the three agy folders
    (Antigravity). agy reading `~/.agents/skills` is undocumented and untested, so for Antigravity it is foreign
    and injected.
  - repo: from the folder up to its git root (the folder alone outside a repo), `.claude/skills` (Claude) and
    `.agents/skills` (Codex and Antigravity).
  - Not sources: `/etc/codex/skills`, the CLIs' bundled system skills, plugin skills (decision 3), legacy
    `.claude/commands` files.
- `foreignSkills(provider, folder)` is what that provider would not see by itself: every discovered skill whose
  source the provider does not read, minus names the provider already has natively. Among foreign duplicates, a global
  skill beats a repo one (as Claude ranks personal above project, so a cloned repo cannot shadow Chad's own skill in
  another provider's session), then Claude, Codex, Antigravity (Chad's ruling, 2026-12-03, reversing my first call).
  Names that differ only in case are one name (a case-insensitive volume holds one link for both), kept as the chosen
  skill spells it.
- Discovery reads directories and frontmatter only: no CLI is spawned. It runs when a run starts or resumes and
  before each turn, so a skill made mid-session reaches the next turn.
- Bounds, each said once in the log when passed: names longer than 64 characters are skipped; at most 500 skills are
  read per source (in name order, 16 at once); a SKILL.md that is not a regular file (a FIFO) is skipped without
  blocking; Antigravity clones at most 200 skills and 200 MB per folder; a link that cannot be made skips that skill
  only.

### Injection, per provider

Orbit keeps its injection folders under `$ORBIT_HOME/skills/<provider>/<key>/`, where `key` is a hash of the
folder's realpath, shared by the sessions in that folder. Each refresh brings the folder to exactly the current
foreign set (adds new, removes stale), so a removed or renamed skill disappears too. Nothing is written into
`~/.claude`, `~/.codex`, `~/.gemini`, `~/.agents` or the repo.

- **Claude:** `<key>/.claude/skills/<name>` symlinks to each foreign skill folder; `buildClaudeArgs` adds
  `--add-dir <key>` on normal runs. The launch settings carry a deny rule for edits under the injection folder
  (`Edit(//<key>/**)`), so a foreign skill is edited only through its real path, with normal approval. Risk: a
  script subprocess writing through the folder is left to the permission mode's own checks, as for any path.
  - A live child scans `<key>` only at launch: before a send whose refreshed set differs from the one the child loaded,
    the adapter sends the CLI's `reload_skills` control request (no turn, nothing in the thread).
  - A child taken back from its keeper is sent a second `initialize`, so its commands are known again.
- **Codex:** `<key>/<name>` symlinks. Because `extraRoots` is server-wide and last-write-wins, the adapter sets
  `extraRoots` to the session's own `<key>` immediately before each `turn/start` and `turn/steer`, inside a lock
  that holds until Codex acknowledges the turn, so concurrent sessions in different folders never start a turn with
  another folder's skills. Risk the build must test first: a running turn keeps the skills it started with when
  another session sets different roots. If it does not, that is a stop for Chad (the alternative is one app-server
  per folder), not a silent widening.
  The Codex TUI in Orbit's terminal (TOOL-302) is another client of the same server, so it reaches it through a relay
  of its own (`terminalRelay.ts`, TOOL-364): its turn-starting calls and `skills/list` wait there for the same lock
  and roots, set for the turn's folder (its environment's, else its cwd, else the thread's), as Orbit's own turns
  do, and a `skills/extraRoots/set` of its own is refused, since the roots are Orbit's to set.
- **Antigravity:** `<key>/.agents/skills/<name>` real folders, cloned file by file with APFS copy-on-write
  (`copyFile` with `COPYFILE_FICLONE`, a plain copy on other volumes) and made read-only, so an agent's attempt to
  edit a foreign skill there fails loudly instead of changing a copy. `session/new` passes
  `additionalDirectories: [<key>]`. Refreshing re-clones only skills whose files changed (size and mtime). A symlink
  that leaves the skill folder is not copied; a skill whose SKILL.md is such a link gets no clone and is not offered.
- Tool-less runs (Tasks) and housekeeping get no injection, as today.

### The `/` menu (both composers)

- Typing `/` as the first character opens a typeahead under the cursor, using the Search bar's combobox pattern
  (focus stays in the textarea, `aria-activedescendant`) and the design system's `DropdownMenuList`. Rows show
  `/name`, the description cut to one line, and where it comes from: `Claude`, `Codex`, `Antigravity`, `Repo`, or
  `Built-in`. Words after `/` filter by prefix, then substring.
- Arrow keys move, Enter or Tab completes the text to `/name ` and leaves the cursor for arguments (it does not
  send); Escape closes; a second Enter sends.
- What it lists, for the session's provider and folder:
  - Live session: what the CLI reports (Claude `initialize` commands minus `terminal_slash_commands`, Codex
    `skills/list` for the folder plus Orbit's Codex commands below, agy `available_commands_update`). This already
    includes the injected skills and the provider's own plugin skills and built-ins.
  - No process yet (a new session, or a session not resumed since Orbit started): `discover(folder)` for that
    provider (native and foreign) plus the provider's built-ins as it last reported them, kept per provider in the
    settings table. Codex calls `skills/list` directly; its server is always up. For Antigravity the foreign skills
    are the ones a session would load, judged without walking a skill tree (TOOL-44): each refresh records a verdict
    per skill in `.orbit-verdicts.json` beside the clones' manifest (whether it was cloned, and its size), and the menu
    applies the 200-skill cap in discovery order and the byte cap from those verdicts. A skill with no verdict yet (new,
    or moved to another folder) is not offered and counts as the most one skill can bring against the byte cap; stale
    verdicts (such a skill, or one removed) start a background refresh the menu never waits on, and the first open
    after it ends offers what it cloned. A message is checked against the same list; a name not on it while the
    verdicts are stale is checked again once a refresh in the send's own action (the one its session start shares)
    has judged it.
- Orbit's own entries: `/model` in a composer that has the model picker opens it (reply mode has no picker, so it is
  not offered there); `/clear` starts a new session in the same folder with the same agent. They are offered whenever
  the target is not held elsewhere, even beside an empty or failed provider list, and are resolved at send time even if
  the menu never opened (a pasted `/clear and start over`): a send that names one with no list yet waits up to 3 s for
  it, and a list that fails or is late does not stop Orbit's own command. That wait is bound to the text and target it
  was sent with: if the box or the target changes first, nothing runs (even once changed back), and words sent
  meanwhile go at once; a later send takes the decision over, and only it may act.
- Not offered for a session another app holds live (a Claude session delivered through its inbox, a Codex thread the
  Codex app holds, for 60 s after its last refusal): Orbit cannot run commands through those paths. The catalog reports
  this as `heldElsewhere`, apart from an empty command list; such a target offers nothing, Orbit's own included.
- No menu where main never reads the message as a command: a handoff's first message, and a fork across providers.
- Kept built-ins are only commands known to apply in every folder (an allowlist): Claude's own unscoped ones, user
  (` (user)`) and synced (` (claude.ai sync)`) commands. Never a project's (` (project)`), an MCP prompt (`mcp__...`,
  whose server may be the project's), a plugin's (`plugin:name`, which may be enabled for one project; it still shows
  while a live process lists it) or an unknown scope, nor an Antigravity workspace's workflow or skill; Codex's are
  Orbit's table of its commands. Lists saved under an earlier rule are dropped on read.
- Before a Codex session starts, Codex's own list for the folder is authoritative (it leaves out disabled skills); the
  disk is read only when that list fails.

### Sending

A message is a command only when its first word, after `/`, exactly names an entry in the menu's current list.
Anything else, including a pasted `/Users/...` path, is sent as text, as today. A command completed from a menu row is
named with the message, so one that has gone since is refused with a clear error rather than sent as text. A command
its provider cannot run as given (a bare `/goal`, a Codex command with attached files) is refused before anything is
recorded, and the composer keeps the text and files.

- **Claude, Antigravity:** the text goes unchanged; the CLI expands it.
- **Codex skill:** the turn's input becomes `{type:'skill', name, path}` (the path `skills/list` reported, which is
  canonical) followed by the text as typed, so the thread shows what Chad wrote.
- **Codex commands** (Orbit's table, since Codex reports none): `/goal <objective>` calls `thread/goal/set`
  (origin `user`; Codex then runs turns toward it by itself), `/goal clear` calls `thread/goal/clear`; `/compact`
  calls `thread/compact/start`; `/review` calls `review/start`, with no arguments on uncommitted changes, otherwise
  with the arguments as custom instructions. A new Codex session whose first message is a command starts its thread,
  then runs the command. After Codex answers a command it runs a turn for, a message sent before that turn starts waits
  for it (up to 10 s) and steers into it.
- **Codex roots lock:** a `turn/start` or `turn/steer` past its deadline keeps the lock until the thread says the turn
  landed (`turn/started` or `turn/completed`, at most 120 s), and the roots are set again next time. A Stop while a send
  prepares its skills or waits for the lock keeps it from the thread (recorded as not delivered); on a run's first
  message its Send again starts the run fresh, and a fork's forks the same session again. A Codex without
  `skills/extraRoots/set` runs turns that have no foreign skills to load, and fails only those that do.

### Settled in review (my calls)

- **Text Orbit adds around a command.** When a message is a command, Orbit does not put anything in front of it:
  held `!` shell output waits for the next message that is not a command; queued Claude replies are not merged
  across a command (each command goes as its own message, in order); a handoff's first message (instruction plus
  context packet) is never treated as a command.
- **Stop on a Codex session with an active goal** pauses the goal (`thread/goal/set` status `paused`) as well as
  interrupting the turn, so Stop stops; Stop waits for the pause, and a refused pause keeps the goal active and is
  Stop's shortfall (the run's error); the run then keeps Stop offered (thread and goal composers) until a Stop confirms
  the pause, on a failed or completed run too (the retry keeps its status). A retry with no session for the run (Orbit
  restarted, its connection went) reads the stored thread's goal (`thread/goal/get`) and pauses it when active; a goal
  it cannot read keeps the retry offered. A retry replaces the error its earlier Stop set on another refusal and clears
  it once confirmed, never touching any other error. A goal that stops being active by other means (`/goal clear`,
  paused, completed) ends the offer too. Turns Codex starts toward a goal show like any other turn. No other goal UI in
  this project.
- **Stop on a Claude loop** stops the session's process (after interrupting a running turn) and resumes the session in
  a short-lived child that can only cancel loops: `--tools CronDelete,ScheduleWakeup` (neither is deferred there),
  `--strict-mcp-config` with no server, `--setting-sources ""` (no settings file's allow rule applies) and default
  permission mode, where Orbit allows only `ScheduleWakeup {stop: true}` and `CronDelete {id}` of a job the record
  showed. Orbit sends its tagged cancel message (hidden from the thread), waits for that turn (at most 60 s), stops the
  child, then reads the record: no loop left is a clean Stop, otherwise the run's error says the loop may still be
  scheduled. Anything a loop tick or queued message started in that child ends with it; the run's next send resumes
  the session as usual. Verified live with haiku (2026-12-03): the child's `system/init` lists exactly those two tools
  and no MCP server, and a Bash grant given for the session earlier has no Bash to apply to. The same path serves a
  failed or completed run whose record shows a loop and a session with no live process (a keeper from an earlier
  launch is taken back first); a record that cannot be read, or a process Orbit cannot reach, is Stop's shortfall,
  never a silent success. A shell or agent still running beside the loop keeps the process and its loop: Stop says so
  and can be pressed again once it is done. Never two Claude processes on one session: a process Stop ends gets 3 s,
  then SIGKILL and 2 s more; one still running then is Stop's shortfall and no restricted child starts (the restricted
  child's own end is waited for the same way). While a Stop is under way, or its restricted child still runs, a
  resume, a send's relaunch or a live-voice hold that would start a process on the session is refused as not
  delivered (Send again), including one already preparing when Stop began; with no live process, Stop reads the
  record through the session's config or that resume's, so a loop there is still cancelled (verified live with haiku,
  2026-12-03: one CronDelete, one process at a time, no tick in the 90 s after). Once Orbit is quitting no restricted
  child starts. The restricted child is Orbit's: it holds the session while it runs (its exit is the session's release), the
  record is not judged while a Stop is under way, and what it wrote (a loop tick before the cancelling turn included)
  counts as Orbit's when the Stop ends, so the run stays driven. A cancellation that falls short (the turn, the
  record, a process that would not exit) keeps the Stop unfinished whether or not a process holds the session: the
  loop stays on the run, Stop stays offered, a retry runs the restricted child again, and only a Stop whose record
  shows no loop clears it. The run's row is the only record of an unfinished Stop (`stop_shortfall`: what it said it
  fell short of, empty when it said nothing), so it outlives a restart; a Stop that cannot tell leaves it as it was.
- **Held replies behind a failed one** wait for it: a new reply replaces a failed one only when nothing waits behind
  it, the ones behind show they wait for it, and its Send again sends it and then the rest in order. Messages held
  behind a command live in memory only (lost on a crash); persisting that queue belongs to the outbox-lane follow-up.
  The quit guard counts them, and a message on its way until its session has it (a first Codex command waiting for the
  roots lock included), unless the run's turn already counts it.
- **`/clear`** starts a Fresh child session under the same card in the thread view (the existing New child session
  flow), and a new session in the same folder from the board composer; the old session is left as it is; text after
  `/clear` is ignored, as in Claude Code. Not offered in the goal composer.
- **Resumed Antigravity sessions** (`session/resume`) must carry `additionalDirectories` too. The build probes this
  first; if agy ignores it on resume, that is a stop for Chad.

### Supported features

The "Slash commands and @ mentions" row splits: slash commands move to supported on all three; @ mentions stay
unsupported.

## Testing

- Unit: discovery over temp folders (sources, names from frontmatter or folder, repo walk stops at the git root);
  the foreign set (native skipped, native names win, duplicate order); injection folders (Claude and Codex symlinks,
  agy read-only clones, refresh adds and removes, re-clones only changed skills); `buildClaudeArgs` adds `--add-dir`
  on normal runs and not tool-less ones; Codex adapter sets roots under the lock before `turn/start`, builds the
  skill input, maps `/goal`, `/goal clear`, `/compact`, `/review`; agy `session/new` carries
  `additionalDirectories`; command parsing (an unknown `/word` and a path stay text).
- Renderer: the menu opens on a leading `/`, filters, completes without sending, Escape closes, labels sources, is
  absent for app-held sessions; `/model` and `/clear`.
- Live (`pnpm test:live`, temp folders, `pnpm codex:tidy` after): for each provider, a skill that only another
  provider reads, invoked as `/name hello`, answers its token; two Codex sessions in different folders, one turn
  running while the other sets its roots, each answer only from their own folder's skills.

## Out of scope

Plugins across providers; installing or managing skills in Orbit; @ mentions; commands in sessions another app holds
live; `/etc/codex/skills` and bundled system skills as sources.
