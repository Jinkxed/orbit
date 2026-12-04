# Slash commands and skills on every provider: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `/` menu in both composers, and every skill on the machine (each provider's global folders and the working
folder's repo skills) usable natively in every Claude, Codex and Antigravity session, plus each provider's own commands.

**Architecture:** `src/main/skills/` discovers skills from every provider's default folders and keeps a per-folder
injection folder per provider (symlinks for Claude and Codex, read-only APFS clones for Antigravity), handed to each CLI
through its own mechanism (`--add-dir`, `skills/extraRoots/set` under a lock, `additionalDirectories`). A command
catalog in main merges what the live CLI reports with discovery and a cached built-in list; the supervisor classifies a
message as a command (`UserMessage.command`) and the Codex adapter turns it into a typed skill input or an app-server
method. The renderer shows a combobox menu built on the Search bar's pattern.

**Tech Stack:** TypeScript, Electron (main, preload, React renderer), vitest (jsdom for renderer, node for live),
`node:fs/promises`, the existing JSON-RPC clients for Codex app-server and ACP.

**Spec:** `docs/superpowers/specs/2026-12-03-cross-provider-skills-design.md` (approved 2026-12-03, TOOL-29). Read it
before any task.

## Global Constraints

- Work only in this worktree; verification floor for every task: `pnpm typecheck && pnpm test` green.
- Never write into `~/.claude`, `~/.codex`, `~/.gemini`, `~/.agents` or the session's repo. Injection folders live only
  under `$ORBIT_HOME/skills/<provider>/<key>/`, `key` = first 16 hex chars of sha256 of the folder's realpath.
- Discovery sources, exactly: global `~/.claude/skills` (claude); `~/.agents/skills`, `~/.codex/skills` (codex);
  `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills` (gemini). Repo, from the folder up
  to its git root inclusive (the folder alone outside a repo): `.claude/skills` (claude), `.agents/skills` (codex and
  gemini). Not sources: `/etc/codex/skills`, bundled system skills, plugin skills, `.claude/commands`.
- Foreign duplicate order: a repo skill beats a global one, then claude, codex, gemini. A provider's native name always
  wins over a foreign one.
- Tool-less runs (`cfg.tools === 'none'`) and housekeeping get no injection.
- Live checks against real Codex run in temp folders, and `pnpm codex:tidy` runs after them. Never launch Orbit through
  LaunchServices; never run a worktree `pnpm dev` on the real data root.
- Commit messages end with `(TOOL-29)` and carry the `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` trailer.
- No em dashes in code comments, copy or docs.

## Review Focus

1. A message that starts with a path (`/Users/chad/x.png is broken`) or an unknown `/word` is sent as plain text,
   unchanged. Pinned in Task 2 (`commandCall`).
2. A skill folder with no `SKILL.md`, unreadable frontmatter, a broken symlink, a name that is not a safe path segment,
   or a source folder that does not exist is skipped (logged once), never thrown. Pinned in Task 3.
3. Two sessions in the same folder refreshing the same injection folder at once end with exactly the current set, no
   `EEXIST`/`ENOENT`. Pinned in Task 4.
4. A source skill edited after it was cloned for Antigravity: the next refresh replaces the read-only clone (it chmods
   before removing). Pinned in Task 4.
5. A Codex skill removed between the menu listing it and the send: the send fails with a clear error naming the skill,
   never a silent turn with no skill. Pinned in Task 7.

## Dependency graph and parallel groups

```
Task 1 (live probes, STOP gate) -> Task 6 (Claude /loop), Task 7 (Codex), Task 8 (Antigravity)
Task 2 (shared types)           -> every task below
Task 3 (discovery)              -> Task 4 (injection), Task 9 (catalog, IPC, supervisor)
Task 4 (injection)              -> Task 5 (Claude), Task 7 (Codex), Task 8 (Antigravity)
Task 10 (renderer menu)         needs only Task 2
Task 11 (features, live e2e)    needs all
```

- Group 0, sequential first: Task 1 and Task 2 (in parallel with each other).
- Group A, parallel after Group 0: Task 3, Task 6, Task 10.
- Group B, parallel after Task 3: Task 4, Task 9.
- Group C, parallel after Task 4: Task 5, Task 7, Task 8.
- Last: Task 11.

---

### Task 1: Live probes as permanent live tests (STOP gate)

**Files:**
- Create: `tests/live/skills.live.test.ts`

**Interfaces:**
- Consumes: nothing from this plan (raw processes, as `tests/live/codex.live.test.ts` and `gemini.live.test.ts` do).
- Produces: three facts recorded in the test names and a comment block at the top of the file, read by Tasks 6, 7, 8.

All three run in fresh `mkdtemp` folders with two test skills built in the test (`probe-alpha` answers `ALPHA-7731`
plus its arguments, `probe-beta` answers `BETA-4402`). Cheapest models: Claude `haiku`; Codex the cheapest model
`model/list` returns; agy default.

- [ ] **Step 1: Write `codex keeps a running turn's skills when another connection sets other roots`.** Start your own
  `codex app-server --listen unix://<tmp>/c.sock` (never Orbit's socket). Client A sets
  `skills/extraRoots/set {extraRoots:[R1]}` (R1 holds `probe-beta`), starts a thread in a temp folder and a turn whose
  input is `[{type:'skill', name:'probe-beta', path:<canonical SKILL.md from skills/list>}, {type:'text', text:'go', text_elements:[]}]`
  and whose text asks the model to first run `sleep 5` and then answer. As soon as `turn/started` arrives, client B sets
  `{extraRoots:[R2]}` (R2 holds only `probe-alpha`). Assert the turn's final message contains `BETA-4402`.
- [ ] **Step 2: Write `agy session/resume honors additionalDirectories`.** `session/new` without injection, one turn,
  close, then `session/resume {sessionId, cwd, mcpServers:[], additionalDirectories:[D]}` where
  `D/.agents/skills/probe-alpha` is a real copy. Assert the `available_commands_update` after the resume lists
  `probe-alpha`, and a prompt `/probe-alpha hello` answers containing `ALPHA-7731 hello`.
- [ ] **Step 3: Write `claude /loop under stream-json schedules and records a loop`.** Spawn `claude` with the args
  `buildClaudeArgs` produces for a temp folder and model `haiku`, send the `initialize` control request and record its
  `commands` names and the first `system/init` `slash_commands` and `terminal_slash_commands`. Send
  `/loop 1m say LOOP-TICK`. Assert: `loop` is in `initialize` `commands`; the transcript (`~/.claude/projects/...`)
  gains an assistant `tool_use` whose name the test records (expected `CronCreate`), and within 150 s a second turn
  answers `LOOP-TICK` without a new user message. Record the tool names and the tool result shape (the job id field)
  in the comment block.
- [ ] **Step 4: Run** `ORBIT_LIVE=1 pnpm vitest run --config vitest.live.config.ts tests/live/skills.live.test.ts`, then
  `pnpm codex:tidy`. Expected: three PASS.
- [ ] **Step 5: Gate.** If Step 1 or Step 2 fails, STOP: do not start Tasks 7 or 8 (Step 1) or Task 8 (Step 2); report
  the failure output to Chad (the alternatives are an app-server per folder, or Antigravity skills lost on resume,
  both his call). If Step 3 shows `/loop` is not available under `-p`, STOP Task 6 and report.
- [ ] **Step 6: Commit** `test: live probes for skill injection and /loop (TOOL-29)`.

### Task 2: Shared command types and parsing

**Files:**
- Create: `src/shared/commands.ts`
- Modify: `src/shared/attachments.ts` (UserMessage), `src/main/providers/types.ts` (ProviderAdapter),
  `src/shared/types.ts` (OrbitBridge)
- Test: `tests/shared/commands.test.ts`

**Interfaces:**
- Produces:
  - `type CommandSource = 'claude' | 'codex' | 'gemini' | 'repo' | 'builtin' | 'orbit'`
  - `interface SlashCommand { name: string; description: string; source: CommandSource }`
  - `interface ReportedCommand { name: string; description: string; terminal?: true }` (what a CLI reports,
    unlabeled; `terminal` marks a terminal-only built-in)
  - `interface SlashCall { name: string; args: string }`
  - `const SOURCE_LABEL: Record<CommandSource, string>` = Claude, Codex, Antigravity, Repo, Built-in, Orbit
  - `type CommandTarget = { runId: string } | { session: SessionRef } | { goalId: string; provider: Provider } | { provider: Provider; folder: string }`
  - `const CODEX_COMMANDS: ReportedCommand[]`: `goal` ("Set a goal Codex works toward; /goal clear ends it"),
    `compact` ("Compact the conversation"), `review` ("Review uncommitted changes, or what you describe")
  - `const ORBIT_COMMANDS: { model: SlashCommand; clear: SlashCommand }`: `model` ("Pick the model"), `clear`
    ("Start a fresh session in this card"), both source `orbit`
  - `function commandCall(text: string, commands: readonly SlashCommand[]): SlashCall | null`
  - `function filterCommands(query: string, commands: readonly SlashCommand[]): SlashCommand[]`
  - `UserMessage.command?: SlashCall`
  - `ProviderAdapter.commands?(runId: string): Promise<ReportedCommand[] | null>`: the live process's list, null when
    the adapter holds no live process for the run.
  - `ProviderAdapter.folderCommands?(folder: string): Promise<ReportedCommand[]>`: a list without a live session
    (Codex only).
  - `OrbitBridge.commands: { list(target: CommandTarget): Promise<SlashCommand[]> }`

- [ ] **Step 1: Write the failing tests** in `tests/shared/commands.test.ts`:
  - `commandCall finds an exact name and its arguments`: list `[{name:'review',...}]`, `'/review  the auth flow '`
    returns `{ name: 'review', args: 'the auth flow' }`; `'/review'` returns `{ name: 'review', args: '' }`.
  - `commandCall leaves paths and unknown words as text`: `'/Users/chad/a.png is broken'`, `'/reviewer x'`,
    `'please /review'`, `''` all return null.
  - `commandCall is case-sensitive and allows a leading newline only as whitespace`: `'/Review'` null; `'\n/review'`
    returns the call.
  - `filterCommands ranks prefix matches before substring matches`: names `['compact','pr-code-review','review']`,
    query `'rev'` returns `['review','pr-code-review']`; query `''` returns all in input order; query `'REV'` same as
    `'rev'`.
- [ ] **Step 2: Run** `pnpm vitest run tests/shared/commands.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/shared/commands.ts` and the three type additions. No adapter implements the new
  optional methods yet.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm vitest run tests/shared/commands.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: shared slash command types and parsing (TOOL-29)`.

### Task 3: Skill discovery

**Files:**
- Create: `src/main/skills/discover.ts`
- Test: `tests/main/skills/discover.test.ts`

**Interfaces:**
- Consumes: `Provider` from `src/shared/types.ts`.
- Produces:
  - `interface SkillSource { dir: string; scope: 'global' | 'repo'; natives: readonly Provider[] }`
  - `interface Skill { name: string; description: string; dir: string; source: SkillSource }` (`dir` is the realpath)
  - `function skillSources(folder: string, home?: string): Promise<SkillSource[]>` (default `homedir()`)
  - `function discover(folder: string, home?: string): Promise<Skill[]>`
  - `function foreignSkills(provider: Provider, skills: readonly Skill[]): Skill[]`
  - `function sourceOf(skill: Skill): CommandSource` (`repo` for repo scope, else the first native provider)

A skill is a directory in a source holding `SKILL.md`; name is frontmatter `name`, else the directory name; description
is frontmatter `description`, else `''`. Frontmatter: the leading `---` block, single-line `key: value`, quotes
stripped (no YAML dependency). A name must match `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` or the skill is skipped.

- [ ] **Step 1: Write the failing tests** over a temp `home` and temp repo (`git init` not needed: a `.git` directory
  marks the root):
  - `lists global skills from every provider folder`: one skill in each of the six global folders; `discover` returns
    six, each with `source.scope === 'global'` and the right `natives`.
  - `walks from the folder up to the git root`: repo root `R/.git`, skills in `R/.claude/skills/a`,
    `R/sub/.agents/skills/b`, and `R/../.claude/skills/outside`; `discover('R/sub')` includes `a` and `b`, not
    `outside`.
  - `outside a repo only the folder itself is read`.
  - `name and description come from frontmatter, else the folder name`: `name: "deploy"` in folder `dep-skill` gives
    `deploy`; no frontmatter gives `dep-skill` and `''`.
  - `skips folders without SKILL.md, broken symlinks, unsafe names and missing sources` (Review Focus 2): none throw;
    result excludes them.
  - `foreignSkills drops what the provider reads natively and native names`: claude-native `simplify` and
    codex-native `simplify`, codex-native `voice`; `foreignSkills('claude', ...)` returns `[voice]`.
  - `foreign duplicates prefer repo, then claude, codex, gemini`: for gemini, global claude `x` and repo-claude `x`
    give the repo one; global claude `y` and global codex `y` give the claude one.
- [ ] **Step 2: Run** `pnpm vitest run tests/main/skills/discover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `src/main/skills/discover.ts`. Skips log once per path via `console.warn('[orbit] ...')`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat: discover skills from every provider's folders (TOOL-29)`.

### Task 4: Injection folders

**Files:**
- Create: `src/main/skills/inject.ts`
- Modify: `src/main/paths.ts` (add `skillsDir()`)
- Test: `tests/main/skills/inject.test.ts`

**Interfaces:**
- Consumes: `discover`, `foreignSkills`, `Skill` (Task 3).
- Produces:
  - `function skillsDir(): string` = `join(orbitHome(), 'skills')`
  - `function injectionDir(provider: Provider, folder: string): Promise<string>`
  - `function refreshInjection(provider: Provider, folder: string, home?: string): Promise<{ dir: string; skills: Skill[] }>`:
    brings the provider's injection folder for `folder` to exactly `foreignSkills(provider, await discover(folder, home))`
    and returns it; calls for the same `(provider, folder)` are serialized (a module-level promise chain per key).

Layout: claude `<dir>/.claude/skills/<name>` symlink; codex `<dir>/<name>` symlink; gemini `<dir>/.agents/skills/<name>`
real directory, files cloned with `copyFile(src, dst, constants.COPYFILE_FICLONE)` (plain copy where cloning is not
supported), files `0o444` and directories `0o555` after the copy; `<dir>/.orbit-manifest.json` records each gemini
skill's files with size and mtimeMs, and a skill is re-cloned only when that changed. Removal of a gemini skill chmods
its tree writable first.

- [ ] **Step 1: Write the failing tests** (temp `ORBIT_HOME`, temp `home`):
  - `claude gets symlinks under .claude/skills`: `lstat(...).isSymbolicLink()` and `realpath` equals the source.
  - `codex gets symlinks at the root`.
  - `gemini gets read-only real copies`: not a symlink, contents equal, `writeFile` on the copy rejects with `EACCES`.
  - `refresh adds new and removes stale skills`: remove a source skill, refresh, its entry is gone; add one, it
    appears.
  - `re-clones only changed gemini skills`: refresh twice with no change, the clone's `ino` is the same; touch the
    source `SKILL.md` with new content, the clone has the new content (Review Focus 4).
  - `concurrent refreshes of one folder end with the current set` (Review Focus 3): `Promise.all` of five refreshes,
    no rejection, exactly the expected entries.
  - `the key is stable per folder realpath`: a symlinked path to the same folder gives the same `injectionDir`.
- [ ] **Step 2: Run** `pnpm vitest run tests/main/skills/inject.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat: per-folder skill injection folders (TOOL-29)`.

### Task 5: Claude: inject with --add-dir and report commands

**Files:**
- Modify: `src/main/providers/claude/args.ts`, `src/main/providers/claude/adapter.ts`
- Test: `tests/main/providers/claude.args.test.ts`, `tests/main/providers/claude.test.ts`,
  `tests/main/providers/claude.keeper.test.ts`

**Interfaces:**
- Consumes: `refreshInjection` (Task 4), `ReportedCommand` (Task 2).
- Produces: `RunConfig.skillsDir?: string`; `KeptClaudeChild.addDir?: string`; `ClaudeAdapter.commands(runId)`.
  Adapter option `injectSkills?: (folder: string) => Promise<string>` (default:
  `(f) => refreshInjection('claude', f).then((r) => r.dir)`), so tests pass a fake.

- [ ] **Step 1: Write the failing tests:**
  - args: `adds --add-dir for a run with a skills folder` (args contain `['--add-dir', '/abs/skills/claude/k']` before
    the session flags); `no --add-dir for a tool-less run`; `refuses a skills folder that is relative or starts with -`.
  - keeper: `a kept child carries addDir and the keeper builds the same args`; `isKeptClaudeChild rejects a non-string addDir`.
  - adapter (fakeClaude): `spawn refreshes the injection folder and passes it` (fake `injectSkills` called with the
    run's folder; recorded argv has `--add-dir`); `commands returns the initialize response's commands, terminal-only ones marked`
    (fake answers `initialize` with `commands:[{name:'probe-alpha',description:'x (project)'},{name:'clear',description:'c'}]`
    and system/init `terminal_slash_commands:['clear']`: result
    `[{name:'probe-alpha',description:'x'},{name:'clear',description:'c',terminal:true}]`, the ` (project)`/` (user)`
    suffix stripped); `commands is null with no live child`; `each send refreshes the injection folder`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.** `argsRefusal` checks `addDir` is absolute, one argument, not starting with `-`.
  `buildClaudeArgs` adds `--add-dir` only when `cfg.skillsDir` and not tool-less; `keptChildOf` copies it as `addDir`.
  The adapter stores the `initialize` success response's `commands` and the latest `terminal_slash_commands` on the
  `Proc`, and marks `terminal: true` on the names its latest system/init lists as terminal-only. Before the first
  system/init it marks none; the catalog (Task 9) filters with its cached terminal names too.
- [ ] **Step 4: Run** the test files. Expected: PASS.
- [ ] **Step 5: Commit** `feat: claude sessions load foreign skills and report commands (TOOL-29)`.

### Task 6: Claude: /loop keeps the session alive

**Files:**
- Modify: `src/shared/types.ts` (`BackgroundJob.kind`), `src/main/providers/claude/background.ts`,
  `src/shared/status.ts` (`liveBackgroundJobs`), `src/main/providers/claude/adapter.ts` (interrupt),
  `src/renderer/thread/TaskList.tsx`
- Test: `tests/main/providers/background.test.ts`, `tests/shared/status.test.ts`, `tests/main/providers/claude.test.ts`,
  `tests/renderer/TaskList.test.tsx`

**Interfaces:**
- Consumes: the tool names and result shape recorded by Task 1 Step 3 (expected `CronCreate` / `CronDelete`).
- Produces: `BackgroundJob.kind: 'agent' | 'shell' | 'loop'`.

- [ ] **Step 1: Write the failing tests:**
  - background: `a scheduled loop starts a loop job and its delete ends it` (transcript lines with the recorded
    create tool_use and result, then the delete tool_use: job present with `kind:'loop'` and `name` the loop's prompt
    on one line, then gone).
  - status: `loop jobs never go stale while the process lives`: a loop job with `recordActivityAt` an hour old is
    still returned by `liveBackgroundJobs`; an agent job is not.
  - adapter: `an idle child with a loop job is not stopped` (fake `pendingJobs` returns a loop job; after the idle
    timeout the child is alive); `Stop on a run with a loop job stops the child` (interrupt with a loop job pending:
    child killed, next send resumes).
  - TaskList: `a loop job shows as Loop` (visually hidden text `Loop`).
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The idle path needs no change beyond the job kind: `jobsPending` already keeps the child.
  "Process gone means no jobs" (`store/external.ts liveJobs`) already ends a loop with its child.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat: claude /loop keeps its session alive, Stop ends it (TOOL-29)`.

### Task 7: Codex: roots lock, skill input, commands, goal pause

**Files:**
- Modify: `src/main/providers/codex/adapter.ts`
- Test: `tests/main/providers/codex.test.ts` (with `fakeAppServer.ts`)

**Interfaces:**
- Consumes: `refreshInjection` (Task 4), `UserMessage.command`, `CODEX_COMMANDS`, `ReportedCommand` (Task 2).
- Produces: `CodexAdapter.commands(runId)`, `CodexAdapter.folderCommands(folder)`. Adapter option
  `injectSkills?: (folder: string) => Promise<string>` (default `refreshInjection('codex', f)` dir).

Behavior: one adapter-wide async lock. Inside it, for a session's folder: `injectSkills(folder)`,
`skills/extraRoots/set {extraRoots:[dir]}`, then the `turn/start` or `turn/steer` (or `skills/list`), released when that
call answers. Not applied to tool-less runs.

- [ ] **Step 1: Write the failing tests** against the fake app-server:
  - `sets the folder's roots before each turn/start and turn/steer`: recorded calls show `skills/extraRoots/set` with
    that run's dir immediately before each.
  - `concurrent turns in two folders never interleave roots and turn start`: two runs send at once; the recorded order
    is set(A), turn/start(A), set(B), turn/start(B) or the B-first mirror, never set(A), set(B), turn/start(A).
  - `a skill command becomes a typed skill input`: message `{text:'/probe-beta hello', command:{name:'probe-beta', args:'hello'}}`,
    fake `skills/list` returns path `/private/x/probe-beta/SKILL.md`; `turn/start.input` is
    `[{type:'skill', name:'probe-beta', path:'/private/x/probe-beta/SKILL.md'}, {type:'text', text:'/probe-beta hello', text_elements:[]}]`.
  - `a skill gone since the menu listed it fails clearly` (Review Focus 5): `skills/list` lacks it; `send` rejects with
    `The skill probe-beta is no longer available`.
  - `/goal sets the goal`: `thread/goal/set {threadId, objective:'ship it', origin:'user'}`; `/goal clear` sends
    `thread/goal/clear {threadId, origin:'user'}`; bare `/goal` rejects `Type an objective after /goal`.
  - `/compact calls thread/compact/start`; `/review` with no args sends target `{type:'uncommittedChanges'}`, with args
    `{type:'custom', instructions:'the auth flow'}`.
  - `Stop pauses an active goal`: after a `thread/goal/updated` notification with status `active`, `interrupt` sends
    `turn/interrupt` and `thread/goal/set {threadId, status:'paused', origin:'user'}`; with no active goal, no goal call.
  - `commands lists skills/list for the folder plus Orbit's Codex commands`; `folderCommands works with no thread`.
  - `a tool-less run sets no roots`.
- [ ] **Step 2: Run** `pnpm vitest run tests/main/providers/codex.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Track `goalActive` per session from `thread/goal/updated` and `thread/goal/cleared`.
  Turns Codex starts toward a goal are handled by the existing notification path; they skip the lock (spec decision 8).
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat: codex sessions load foreign skills, run skills and commands (TOOL-29)`.

### Task 8: Antigravity: additionalDirectories and commands

**Files:**
- Modify: `src/main/providers/gemini/adapter.ts`
- Test: `tests/main/providers/gemini.test.ts` (with `fakeAcpAgent.ts`)

**Interfaces:**
- Consumes: `refreshInjection` (Task 4), `ReportedCommand` (Task 2).
- Produces: `GeminiAdapter.commands(runId)`. Adapter option `injectSkills?: (folder: string) => Promise<string>`.

- [ ] **Step 1: Write the failing tests:**
  - `session/new and session/resume carry the injection folder`: both requests have `additionalDirectories:[dir]` for a
    normal run; a tool-less run has none.
  - `each prompt refreshes the injection folder first`.
  - `commands are the session's last available_commands_update`, including one that arrives before `session/new`
    answers (kept per ACP session id, so the early update is not lost); `commands is null with no live session`.
- [ ] **Step 2: Run** `pnpm vitest run tests/main/providers/gemini.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Keep `availableCommands` per `sessionId` on the connection, read from every
  `available_commands_update` (today only the tool-less guard reads it).
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat: antigravity sessions load foreign skills and report commands (TOOL-29)`.

### Task 9: Command catalog, IPC, supervisor and reply rules

**Files:**
- Create: `src/main/skills/catalog.ts`
- Modify: `src/main/supervisor.ts`, `src/main/sessions.ts`, `src/main/ipc.ts`, `src/preload/index.ts`,
  `src/main/app.ts` (wiring)
- Test: `tests/main/skills/catalog.test.ts`, `tests/main/supervisor.test.ts`, `tests/main/sessions.test.ts`,
  `tests/main/ipc.test.ts`

**Interfaces:**
- Consumes: Task 2 types, `discover`, `sourceOf` (Task 3), `ProviderAdapter.commands?` / `folderCommands?`,
  `getSetting`/`setSetting`.
- Produces:
  - `class CommandCatalog { constructor(deps: { db; adapters: Record<Provider, ProviderAdapter>; resolve(target: CommandTarget): Promise<{ provider: Provider; folder: string; runId: string | null; heldElsewhere: boolean }> }); list(target: CommandTarget): Promise<SlashCommand[]>; call(target: CommandTarget, text: string): Promise<SlashCall | null> }`
  - Settings key per provider `commands.builtins.<provider>`: JSON `{ commands: ReportedCommand[]; terminal: string[] }`.
  - IPC `orbit:commands:list (target) => SlashCommand[]`; bridge `commands.list`.

Listing rule (spec "What it lists"): `heldElsewhere` gives `[]`. A live list from the adapter is labeled by matching
names to `discover(folder)` (`sourceOf`), else `builtin`; the names that are not discovered skills are saved as the
provider's built-ins. With no live list: `discover(folder)` for the provider (natives plus `foreignSkills`), plus the
cached built-ins; Codex uses `folderCommands`. Codex lists always add `CODEX_COMMANDS` as `builtin`. Commands marked
`terminal`, or named in the cached `terminal` list, are saved to that list and never listed. Duplicates by name keep the
first.

- [ ] **Step 1: Write the failing tests:**
  - catalog: `labels a live list by where each skill lives` (live `['probe-alpha','compact']`, discovery has
    `probe-alpha` in `~/.codex/skills`: sources `codex`, `builtin`); `saves built-ins from a live list and uses them
    without one`; `with no live list, lists discovered skills plus cached built-ins`; `a session another app holds lists nothing`;
    `call classifies against the same list` (`'/compact'` gives the call, `'/nope'` null).
  - supervisor: `startRun marks a command message` (FakeAdapter receives `command:{name:'compact',args:''}`);
    `a handoff's first message is never a command`; `continueRun holds a command sent mid-turn until the turn ends`
    (run active, send `/compact`: adapter.send not called; emit `turn.completed`: called once with the command);
    `held commands go one per turn, in order`; `a held command left by Stop becomes an uncertain delivery`
    (interrupt with one held: event `delivery.uncertain` with its text).
  - sessions: `a command reply keeps held shell output for the next message` (held shells present, reply `/compact`:
    sent text is exactly `/compact`, shells still held; a following plain reply carries them).
  - ipc: `orbit:commands:list validates the target` (rejects `{}` and a target with a non-string folder).
- [ ] **Step 2: Run** the four test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Supervisor gets an optional `commands?: Pick<CommandCatalog, 'call'>` dependency; it
  classifies only when `message.command === undefined`, never when `opts.handoff` or `opts.firstMessage` is set. Held
  commands live in a `Map<runId, UserMessage[]>` released on `turn.completed`; dropped (as `delivery.uncertain`) on
  interrupt or `run.failed`. `replyToSession` classifies before `withShellContext` and, for a command, sends without the
  shells and leaves them held.
- [ ] **Step 4: Run** the test files. Expected: PASS.
- [ ] **Step 5: Commit** `feat: command catalog, IPC and command delivery rules (TOOL-29)`.

### Task 10: The `/` menu in both composers

**Files:**
- Create: `src/renderer/composer/SlashMenu.tsx`, `src/renderer/composer/useSlashMenu.ts`
- Modify: `src/renderer/composer/SessionComposer.tsx`, `src/renderer/composer/Composer.tsx`,
  `src/renderer/composer/ModelPicker.tsx`, `src/renderer/thread/ThreadView.tsx`
- Test: `tests/renderer/SlashMenu.test.tsx`, `tests/renderer/SessionComposer.test.tsx`,
  `tests/renderer/Composer.test.tsx`, `tests/renderer/ModelPicker.test.tsx`

**Interfaces:**
- Consumes: `SlashCommand`, `filterCommands`, `SOURCE_LABEL`, `ORBIT_COMMANDS`, `CommandTarget`, `bridge.commands.list` (Task 2).
- Produces:
  - `function useSlashMenu(opts: { text: string; target: CommandTarget | null; orbit: SlashCommand[]; list(target: CommandTarget): Promise<SlashCommand[]> }): { open: boolean; items: SlashCommand[]; activeName: string | null; onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): SlashKey; complete(name: string): string; comboboxProps: Record<string, string | boolean> }`
    where `type SlashKey = { handled: false } | { handled: true; text?: string }`.
  - `ModelPicker` prop `openRequest?: number` (a new value opens its menu).
  - `SessionComposerProps.onClear?(): void` (reply mode only); ThreadView passes one that opens the New child session
    flow as Fresh.

Targets: SessionComposer start mode `{provider, folder}` from its pickers; reply mode `{session}`; goal Composer
`{runId: lastRun.id}` when continuing, `{goalId, provider}` when starting a run. Orbit entries: `/model` only where a
model picker is live (start mode; goal composer on New run); `/clear` only in reply mode with `onClear`.

- [ ] **Step 1: Write the failing tests:**
  - `opens on a leading slash and lists the target's commands with source labels` (fake bridge returns three; rows
    show `/review`, its description, `Codex`).
  - `filters as you type`, `does not open for a slash after the first character` (`'see /review'`).
  - `Enter or Tab completes to "/name " without sending` (onReply not called; textarea value `/review `); `a second
    Enter sends`.
  - `Escape closes the menu and keeps the text`.
  - `arrow keys move the active row; aria-activedescendant follows`.
  - `no menu when the list is empty` (a session another app holds).
  - `/model opens the model picker in start mode and is absent in reply mode`.
  - `/clear calls onClear and clears the box`.
  - ModelPicker: `openRequest opens the menu`.
- [ ] **Step 2: Run** `pnpm vitest run tests/renderer/SlashMenu.test.tsx tests/renderer/SessionComposer.test.tsx tests/renderer/Composer.test.tsx tests/renderer/ModelPicker.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** on the Search bar's combobox pattern (`src/renderer/search/Search.tsx:265-301`): focus
  stays in the textarea, `role="combobox"`, `aria-autocomplete="list"`, `aria-activedescendant`, a
  `DropdownMenuList role="listbox"` of `MenuOption` rows. While the menu is open, Enter and Tab complete instead of
  sending; an IME Enter never completes. The list is fetched when the menu opens, once per opening. Design-system
  tokens only, no new colors.
- [ ] **Step 4: Run** the tests. Expected: PASS. Then `ORBIT_HOME=$(mktemp -d) pnpm dev` (or the fixture preview),
  type `/` in the board composer and in a thread, and screenshot both.
- [ ] **Step 5: Commit** `feat: slash command menu in the composers (TOOL-29)`.

### Task 11: Supported features and end-to-end live tests

**Files:**
- Modify: `src/renderer/SupportedFeatures.tsx`, `tests/live/skills.live.test.ts`
- Test: `tests/renderer/SupportedFeatures.test.tsx`

**Interfaces:**
- Consumes: every earlier task.

- [ ] **Step 1: Write the failing tests:**
  - SupportedFeatures: `slash commands are supported on every provider` (row `Slash commands and skills from every
    provider` reads Yes, Yes, Yes); `NOT_SUPPORTED` lists `@ mentions in the composer` and no longer mentions slash
    commands.
  - live, through the adapters with real injection: `claude runs a skill only Codex reads` (`~/.codex`-style source in
    a temp `home`, `/probe-beta hello` answers `BETA-4402`); `codex runs a skill only Claude reads`
    (`/probe-alpha hello` with `command` set answers `ALPHA-7731`); `antigravity runs a skill only Claude reads`;
    `two codex sessions in different folders each see only their own repo skills`.
- [ ] **Step 2: Run** `pnpm vitest run tests/renderer/SupportedFeatures.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the table change.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`, then
  `ORBIT_LIVE=1 pnpm vitest run --config vitest.live.config.ts tests/live/skills.live.test.ts` and `pnpm codex:tidy`.
  Expected: all PASS.
- [ ] **Step 5: Commit** `feat: slash commands listed as supported on every provider (TOOL-29)`.
