# First-run setup: detect installed agents, set defaults

Ticket: TOOL-6.

## Intent

Orbit drives three agent CLIs: Claude Code (`claude`), Codex (bundled in the ChatGPT app) and Gemini (`agy`). Today it
assumes Claude everywhere: a new session starts on Claude, and housekeeping defaults to Claude (Haiku), which fails
silently on a machine without it. Orbit is becoming an app other people install, so it has to look at what is on the
machine and set itself up from that.

Chad's words: "on install we need to see whats installed and set those as the defaults, if they have both then ask the
user which they'd prefer to use."

## Decisions (Chad, 2026-12-02)

1. **One question**: "Which agent should Orbit use by default?", listing only installed agents. The pick (the
   preferred agent) seeds new sessions, housekeeping and For You; each stays changeable on its own in Settings.
2. **Who sees it**: any install with two or more agents and no preferred agent yet, existing installs included (Chad
   sees it once). With exactly one installed, it is used silently, no screen.
3. **None installed**: setup says so, links to install each agent, and has a Check again button. The board opens once
   one is found.
4. **Housekeeping follows the preferred agent**, on any of the three: Gemini gets a housekeeping backend.

## Goals

- A fresh install with one agent never sees a question and every default works.
- A machine with several agents gets one short question, once.
- No default ever points at an agent that is not installed without saying so.

## Non-goals

- Installing or signing in to a CLI for the user (setup links out; sign-in stays in each CLI).
- A multi-step wizard, a tour, or onboarding beyond this choice.
- Per-surface pickers on the setup page (Settings keeps those).

## Anti-goals (a failure even if it works)

- Launch waits on a slow login shell with nothing on screen.
- An explicit choice Chad already made in Settings (housekeeping on Terra, For You on Codex) is overwritten.
- A question when there is nothing to choose.

## Approaches

1. **Full-window setup page in the renderer (picked).** Shown at launch, before the board, when setup is due. Main
   detects the three CLIs over IPC; the page reuses the Settings page's layout and the design system. Room for the
   install links and Check again; one renderer, no new window.
2. A dialog over the board. Lighter, but the none-found case blocks the board anyway, and a dialog has little room for
   install help.
3. A native macOS alert from main. Outside the design system; no room for install links. Dropped.

## Design

### Detection (main)

- `detectAgents()` checks all three in parallel and returns, per provider, `{ installed: boolean, path?: string }`:
  Claude through `resolveClaudeBin` (honors `ORBIT_CLAUDE_BIN`, else `claude` on the login shell's PATH), Codex through
  `codexBinPath` plus an executable check, Gemini through `resolveGeminiBin` (`ORBIT_GEMINI_BIN`, else `agy`).
- Runs once at launch, off the window's critical path; the result is cached in memory and exposed over IPC
  (`orbit:agents:detect`, with a `fresh` flag that re-runs it for Check again).
- The login-shell lookups can take seconds: the renderer shows the app's normal launch state while detection runs and
  only then decides whether setup is due.

### One stored choice, everything else derived

- New setting `agent.preferred` (a provider). Setup writes only this.
- A shared, pure `setupState(detected, preferred)` decides: `none` (nothing installed), `choose` (two or more installed
  and `agent.preferred` unset, or set to one no longer installed), or `ready`. With exactly one installed and no
  preferred agent, main writes that one silently.
- Defaults read through the preferred agent when their own setting is unset:
  - **New sessions**: the composer's starting model is the preferred agent's `DEFAULT_MODEL` instead of the hardcoded
    Claude one (the existing "continue the last run's model" behavior is unchanged).
  - **Housekeeping**: `housekeepingBackend(unset)` resolves to the preferred agent instead of `claude`. An explicit
    value (including Off) still wins.
  - **For You**: an unset provider resolves to the preferred agent (today it falls back to housekeeping, else Claude).
- Unset preferred agent on a machine that has not run detection yet (tests, the fixture) keeps today's Claude default.

### Setup page (renderer)

- Covers the content area like Settings does, with the Settings page's measure, type and spacing; clean white ground,
  no cards (global 3.2). No tab strip interaction until it is done.
- **Choose state**: title "Welcome to Orbit", one line on what the choice does, then the three agents as rows: an
  installed one is a radio with its name and where it was found; one that is not installed is shown dimmed with an
  Install link. Continue writes `agent.preferred` and opens the board.
- **None state**: the same three rows, each with Install, a line saying Orbit needs at least one, and Check again,
  which re-runs detection.
- Settings > General gains a **Default agent** row (installed agents only), the same choice made later.

### Gemini housekeeping backend

- `GeminiHousekeeper` alongside the Claude and Codex ones runs each call over `agy acp --disable-telemetry --agent
  orbit-housekeeping` (agy's print mode cannot turn telemetry off, which the Gemini provider's privacy floor requires),
  in a fresh empty temp folder holding the agent definition, under the same `runCall` timeout, cancel and dispose rules.
  ACP has no structured-output flag: the prompt asks for the task's JSON and `parseOutput` validates it.
- Isolation matches the other two: the agent has no tools, no default components, no MCP or customizations; every
  permission request and any tool call fails the call at once; a session offering any command beyond the tool-less
  agent's own (an allowlist in `agentDef.ts`, so an agy update fails loudly) is stopped before the prompt. A live probe
  proves it cannot read a file it is told to read.
- Each call's saved agy conversation is removed after the child exits; each pending one is a `<pid>-<id>` marker file
  under ORBIT_HOME, swept at the next launch once its process is gone, and quit closes the windows and waits up to 3 s
  for cleanup. agy keeps a preview row in its own
  `conversation_summaries.db`, which Orbit does not modify.
- `HOUSEKEEPING_MODELS.gemini` and a Gemini option in the Housekeeping picker, labeled by its model.
- Connector lookups (`usesConnectors`) stay on Claude: they run only when Claude is installed; otherwise the decision
  job keeps an unclear candidate un-looked-up, and every backend's router does the same instead of failing.

### For You on Gemini (Chad, 2026-12-02: build it now)

- For You runs as a tool-less session (`tools: 'none'` in `src/main/foryou/runner.ts`); the Gemini adapter refuses
  those today (`src/main/providers/gemini/adapter.ts`, "a tool-less session is not supported"). Build tool-less Gemini
  sessions over ACP so For You runs on any of the three.
- Isolation matches the Claude and Codex tool-less sessions: no file, shell, web or MCP tools, proven by a live probe
  (it cannot read a file it is told to read). It is the housekeeping agent's definition and allowlist (`agentDef.ts`):
  a turn that calls a tool, or a session offering a command beyond the allowlist, is stopped and its run failed.
- `FOR_YOU_DEFAULTS.gemini` (model and effort), and the For You picker offers Gemini once installed.

### Detection that fails, and stale choices (builder's calls, from the builder check)

- **Unknown is its own state.** A lookup that throws or times out (the login shell's 10 s limit) reads `unknown`, not
  `not installed`. `setupState` never writes `agent.preferred` silently, and never shows `none`, while any agent is
  unknown; it shows `choose` only from agents known to be installed. Detection runs again at the next launch and on
  Check again.
- **Every default picks an installed agent**, not only the three above: the second opinion and review default
  (`defaultCompareChoice`) picks an installed agent other than the source's.
- **Pickers show what can run**: the model picker dims a provider that is not installed and says "Not installed"; the
  Housekeeping, For You and Default agent pickers list only installed agents (plus Off where it exists).
- **A stale explicit choice** (housekeeping set to Codex, then the ChatGPT app removed) falls back to the preferred
  agent at run time, and its Settings row says so ("Codex is not installed; using Claude"). The stored value is kept,
  so reinstalling restores it.
- With only one agent installed, a stale preferred agent is rewritten to that one silently.
- Background work that runs before the question is answered (housekeeping, ticket refreshes) uses the default it would
  have used before this change; connector-backed work (lookups, ticket refreshes) runs only when Claude is installed.

## Testing

- `setupState` and the derived defaults as pure unit tests: every installed combination, preferred set or unset or
  stale, explicit settings winning.
- Detection with fake resolvers (found, missing, slow, throwing).
- Renderer tests for both setup states, Continue writing the setting, Check again re-running detection, and the
  Settings Default agent row.
- Fixture states for each setup screen, screenshotted through the fixture preview.
- Live test: the Gemini housekeeper answers title and waiting on the real `agy`, and the isolation probe.

## Left to the builder

- Exact copy beyond the title, install link targets, whether rows show the found path or a version.
- The Gemini housekeeping model id (the fastest one `agy` offers; check its model list live).
- How `agy` is kept tool-less and settings-free (`--settings` keys, flags), proven by the probe.
- Where the launch-time detection is kicked off in main, and how the renderer learns setup is due.
