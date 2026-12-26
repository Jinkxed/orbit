# Orbit agent guide

Orbit is Chad's MIT-licensed macOS Electron app for Claude Code, Codex, Gemini (Antigravity) and GitHub Copilot CLI
sessions. See the [user guide](docs/using-orbit.md) and [provider support table](docs/provider-support.md) for
their scope. This file is the guidance shared by every coding agent that works here.

`main` is the integration branch, and the first entry in `git worktree list` is the main checkout. Its `origin`
is the public `section4-ed/orbit` on GitHub. There are no PRs and no CI on
it: changes merge locally through the lifecycle below.

origin's `main` is a squashed public mirror of local `main`, never local `main` itself. Local `main` keeps the full
history and is never pushed (never run `git push origin main`). `ship` publishes each merge as one new commit on
origin's `main` whose tree is that merge's, with the ship summary as its message and Chad's GitHub noreply address as
author (`ORBIT_PUBLIC_AUTHOR` overrides it). Every ship origin lacks goes out as its own commit, so a ship whose
publish failed is published by the next one with its own summary; `node scripts/worktree.mjs publish [--internal]
"<summary>"` does the same by hand, a retry after a failed push (its summary is used only for a commit on `main` that
is not a ship's merge). The last commit on `main` that was published is kept in `refs/orbit/published`, a local ref
that is never pushed (never delete it: without it, publishing falls back to finding origin's tree on `main`, which a
revert can fool, and says so). When no commit on `main`'s first-parent line has origin's tree, it publishes `main` as
one commit with that summary and says so.

## Local workflow and publication privacy

Read the main checkout's local instructions at `$(git rev-parse --path-format=absolute --git-common-dir)/orbit-local.md`
when present. Keep private tracker details, real session captures and organization names out of tracked files.
Use invented examples for test data and demos.

Use one matching fetch and push URL for a protected mirror. Before publishing to the official mirror,
install Gitleaks and provision `orbit-public.json` in the common Git
directory from the maintainer's private copy. Forks can opt in with their own file. Its `patterns` are case-insensitive
regular expressions for private names, paths and ticket identifiers. Its `reviewed` list contains Git blob IDs of
manually checked binary assets and JSONL recordings, and `fixtureIds` lists approved synthetic UUIDs. Review new captures and replace
real identifiers before adding entries. Never copy the policy into a commit. Ship checks the candidate tree before
merging, and publication checks every outgoing tree and message before pushing, including retries.

For a private mirror checkout with an existing public `origin/main`, install the local Git guard from the trusted
primary checkout:

```sh
node scripts/install-public-pre-push.mjs
```

The installer copies the hook and scanner into the common Git hooks directory so linked worktrees use the same
copies. It refuses a symlinked hooks directory, an existing pre-push hook, an Orbit hook bundle, or a configured
`core.hooksPath`. To update the hook, inspect and remove the installed `hooks/pre-push` and
`hooks/orbit-public-pre-push` entries in the common Git directory, then rerun the installer. Keep Node and Gitleaks
on the pushing process's `PATH` and the private policy in the common Git directory.

The guard accepts the publication command's single raw commit ID update to the existing `origin/main`, with one
matching fetch and push URL and a linear fast-forward from the remote's advertised tip. The remote tip must be
available locally and its history must be separate from local `main`. The guard checks each outgoing snapshot and
its commit metadata. It rejects branch sources, other destinations, ref creation and deletion, tags, merges, mixed
updates, and history rewrites. When the advertised tip is missing locally, fetch `origin` before retrying.

Git gives the hook pending ref updates. A fast-forward requested with `--force` looks the same as an ordinary
fast-forward. Install only after bootstrapping the public branch. The guard is local to this clone and can be
bypassed by `git push --no-verify` or a hook-path override. Existing public history and the coverage of the private
policy and Gitleaks rules still require maintainer review.

## Plugins and integrations

Start with [the plugin guide](docs/plugins.md) before adding a service integration. Prefer a plugin for a
service-specific tab, Home action, session labels, linked records or reviewed context. Keep the service's UI,
queries, matching rules and dependencies in the sibling `orbit-plugins` repository.
Use [Session Shortcut](examples/session-shortcut/) for a basic view and
`orbit-plugins/plugins/linear` for an approved connector.
An Orbit plugin is separate from a provider plugin, MCP server or scheduled managed agent.

Orbit owns installation, trust, identity, isolated views, navigation, session lifecycle and Send. If an integration
needs something the bridge cannot do, describe the missing capability and the data it exposes. Review any new
authority with Chad before extending the shared API. Keep provider details in the connector adapters. Plugins declare reviewed read mappings and never select
a connection themselves. Test discovery, account changes, cancellation, revocation and replay with synthetic providers
in `tests/main/plugins/`. Ship the host contract before releasing a plugin that pins it.
List official plugins by verified repository ID, owner ID and manifest ID in `src/shared/plugins/catalog.ts`.
Keep descriptions and raster previews in the release ZIP. Check update discovery, review, rollback and removal
with fixture releases. Never grant a bundled or familiar publisher a shortcut around review. Keep the core usable with zero plugins.

For host changes follow [the boundary and testing checklist](docs/plugin-architecture.md). Keep the parser,
preload, portable declarations, examples and docs in sync. Check actual archives with `node --run plugin:check -- <zip> <tag>`.
Keep synthetic fixtures here so normal Orbit tests work without another checkout or a live account.

## Capability discovery

Follow the [contributor map](docs/architecture.md). Add each native workflow to the catalog in
`src/shared/capabilities.ts` (Mac entries live in `src/shared/desktopCapabilities.ts`) with a stable ID, owner, purpose, search terms,
destination, prerequisites, limits, approval kind and related IDs. Tool IDs match their MCP names. Advance
the entry revision when its meaning changes. Add or remove its binding and schema together in
`src/main/sessionTools/mcp.ts`. Review Gemini Auto permissions separately. Keep provider comparisons in
`src/shared/providerFeatures.ts` and check the public website against the bundled catalog.

Resolve from the caller's run and actual bindings. Return only reviewed metadata. Missing evidence stays
unverified. Discovery never scans history, starts a provider, refreshes a catalog, requests approval or
executes a workflow. Recheck live scope and authorization in the action itself. Test both an unavailable
feature and a successful lookup in `tests/main/sessionTools/capabilities.test.ts`.

## Commands

- `pnpm typecheck` and `node --run test` (vitest) are the verification floor for every change. Run the suite with
  `node --run test`, not `pnpm test`: on Chad's Mac an endpoint-security agent adds most of a second to every process
  started under a `#!` script and everything below it, and pnpm is one, so `pnpm test` makes every real-process test
  (git, shells, stand-in CLIs) tens of times slower. `node --run` starts the same script with no `#!` in the chain.
  Pass files after `--` (`node --run test -- tests/main/shell.test.ts`).
- The suite runs on the repo's Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`), the Node the app ships on, not on
  the `node` in your PATH: the same agent takes about twice as long to start nvm's 127 MB `node` as the Electron
  binary (measured 2026-12-04 beside a full run: median 0.7 s against 0.4 s, worst 8.5 s against 3.8 s), and every
  test worker, stand-in CLI and keeper is one such start. On `node` the real-process stage failed 9 tests on time
  limits; on Electron, minutes apart, none. It runs `Electron Helper.app`'s binary, not `Electron.app`'s: vitest
  sets `process.title`, which checks the process in with LaunchServices, and under the main bundle every worker
  became a Foreground app with its own Dock tile; the helper bundle is `LSUIElement`, so it stays out of the Dock
  (probed 2026-12-07 with `lsappinfo list`: `process.title` set under each binary as Node registered `Foreground` and
  `UIElement`; without it, neither registered). Stand-ins reach it by `node_modules/.orbit-test-node`, a link with no
  spaces for their `#!` line (tests/fixtures/nodeLauncher.ts).
- A flaky test, or one that is not testing the right thing, is fixed at its root in the branch that meets it, whatever
  the branch's change is: no rerunning until green, no longer timeouts, no skipping, no handing it back as "unrelated".
  Find why it fails (a dependency on the machine, its load, the user's shell or data, timing) and remove that cause.
- Process starts wait on the process, not a clock (Chad, 2026-12-04). On Chad's Mac every start of a program that is not
  Apple's queues on the endpoint-security agent (measured up to 17.6 s), so no bound sized to that queue is right: in
  Orbit, a start waits while the process runs, fails at once with its output when it exits, and is ended by Stop; in
  tests, wait with `waitUntil` (tests/processes.ts), passing the process's exit when there is one, and set no per-test
  limit under the processes stage's 30 s (vitest.config.ts).
- `pnpm build`, `pnpm dev` build and run the app.
- On macOS the Codex shell sandbox can block LaunchServices and abort a new Electron or Chrome process at startup.
  This includes Playwright, even headless Chrome. When a check needs a GUI launch, request the required permission
  for that command before the first attempt if allowed. Respect a denial. Keep the temporary profiles described below.
- `pnpm test:live`, `pnpm acceptance`, `pnpm bakeoff` hit real CLIs and are slow; run them when the change
  touches what they cover, not as a dev-loop gate.
- A worktree `pnpm dev` on the real data root takes Orbit's single-instance lock, so while Chad's Orbit runs, check
  worktree builds with `ORBIT_HOME=$(mktemp -d) pnpm dev` (or `pnpm smoke`, or the fixture preview), never against
  the real root.
- `ORBIT_USAGE=0` turns off Orbit's usage reads (each provider's usage CLI, run every few minutes) and its model reads
  (each provider's model list, read daily); smoke reads neither. The model lists saved in `models.json` still load.
- `pnpm codex:tidy` archives the Codex threads Orbit's checks left in Chad's Codex app (Orbit-made threads in temp
  folders). `ship` runs it. Any check you run against real Codex must run in a temp folder, so it is tidied, never in
  a real project.
- `pnpm package:local` builds `dist/mac-arm64/Orbit.app`, ad hoc signed, to check packaging without a certificate.
  Check it with `ORBIT_SMOKE=1 dist/mac-arm64/Orbit.app/Contents/MacOS/Orbit` (a temp data folder, never Chad's).
- Never launch Orbit through LaunchServices in a check (`open -a`, `open -b com.jinkxed.orbit`, `open orbit://...`):
  `open` ignores `ORBIT_HOME`, can pick any registered Orbit.app, and that copy then starts on Chad's real data root,
  rewrites his Claude and Codex approval hooks and takes the `orbit://` scheme (it happened on 2026-12-03). A check
  that must exercise LaunchServices copies the app and gives the copy its own bundle id first.

## Reusing UI

Before adding a view of existing work, find the component, state, actions and regression tests that already
serve it. Reuse those pieces. Extend a shared component with a small optional prop for a genuine contextual
difference. If the existing behavior cannot be shared, explain the constraint and cover the difference in tests.

Home and Plan render session cards with `src/renderer/board/SessionCard.tsx`. Use `useOrderedCards` with the
shell's `BoardOrder` and `useCardActions` from `src/renderer/board/useSessionCards.ts`. Filter the ordered cards
for the view. Sorting again by activity makes live cards jump. Exercise the same updates across views, including
navigation, new arrivals, pins and side sessions, in `tests/renderer/Attention.test.tsx` and `Board.test.tsx`.

## Performance rules

Orbit's work is proportional to what changed, not to how many sessions exist. Features have put that cost back
before without breaking anything: each one worked, and each read the whole board again. So a branch that breaks a
rule below is a regression even when every feature works. Each rule names the tests that fail when the work comes
back; never weaken or delete one to land a branch. Fix the branch, or take the rule to Chad.

- **A change event names its rows.** `broadcast` carries the run or session ids it is about, and every consumer
  patches only those rows. An event with no ids makes every consumer reload its whole list, so each one still sent
  has a comment saying why its rows cannot be known, and `tests/main/layers.test.ts` counts them per file.
  `tests/main/rowChanges.test.ts`.
- **Nothing in the main process rebuilds the board on a change event.** The menu bar, the dot, the iPhone and
  anything new that shows or counts sessions read the shared projection (`src/main/boardProjection.ts`).
  `tests/main/layers.test.ts` lists the files that may use the board readers and how often: a new file or one more
  read is a decision, written there with its reason. `tests/main/boardProjection.test.ts`.
  The menu checks affected attention groups and their time boundaries. Count family builds there and
  sort comparisons for named patches in `tests/main/rowChanges.test.ts`.
- **The window renders what changed.** Unchanged rows keep their identity across reloads
  (`src/renderer/state/shareRows.ts`) and the actions the app shell hands down are stable, so one changed session
  renders one card and nothing renders for a session that is not on screen. `tests/renderer/Board.test.tsx`,
  `tests/renderer/quietUpdates.test.tsx`, `tests/renderer/useOrbit.test.tsx`.
  Previous work mounts only nearby batches and retains the current position on Back. Count mounted cards,
  offscreen edits and covered reads in `tests/renderer/PreviousWork.test.tsx`.
- **Nothing runs for a window no one is looking at.** While the window is hidden the board's lists and the open
  thread read nothing, then catch up once when it shows. Ticket and usage refreshes pause the same way, a hidden
  idle terminal is polled slowly, and the preview port check stops behind another page.
  Dot briefings read choices on open and only selected threads at preview and send. Count those reads in
  `tests/main/dot/briefing.test.ts` and `tests/renderer/DotBriefing.test.tsx`.
  Plan reuses the board projection. Count changed child renders, visible schedule reads, selected meeting
  links and named reminder refreshes in `tests/renderer/Attention.test.tsx`, `tests/renderer/DayWorkspace.test.tsx`
  and `tests/renderer/Plan.test.tsx`. Check reminder IDs at scheduling and delivery in `tests/main/reminders.test.ts`.
  Count indexed relationship lookups, session ID replacements and on-demand reads in
  `tests/main/store/linkedWork.test.ts`, `tests/main/store/workRelations.test.ts`,
  `tests/main/sites/siteRelations.test.ts`, `tests/renderer/LinkedWork.test.tsx` and `tests/renderer/Workflows.test.tsx`.
  Plan reads only the linked Calendar Agent’s settled attempts and coalesces hidden changes on return.
  Count reads and hourly starts in `tests/renderer/DayWorkspace.test.tsx` and `tests/main/managedRuns.test.ts`.
  Searching for an inbox reply session reads the projection only on input. Count reads in
  `tests/renderer/Workflows.test.tsx`. Calendar setup rechecks only its unbound proposals on configuration
  changes and skips them on pause and hourly runs (`tests/renderer/Agents.test.tsx`).
  The local day clock pauses both timers while hidden and catches up on return (`tests/renderer/useToday.test.tsx`).
  A named title edit recomputes only its affected family and jobs. Keep the incremental index in sync with a
  full calculation (`tests/renderer/boardProjection.test.ts`, `tests/renderer/quietUpdates.test.tsx`).
  Managed editors follow the selected agent, caller and linked session tree. Count reads on unrelated updates,
  hidden catch-up and relinking in `tests/main/managedRuns.test.ts`, `tests/renderer/ManagedAgents.test.tsx` and
  `tests/renderer/ManagedScheduleCard.test.tsx`.
  Session start proposals coalesce hidden changes into one read on return (`tests/renderer/ThreadView.test.tsx`).
  Live MCP status reads only the active run and coalesces hidden or covered changes on return (`tests/renderer/LiveStatus.test.tsx`, `tests/renderer/ThreadView.test.tsx`).
  The Pins menu reads site shortcuts only while open and coalesces hidden updates on return
  (`tests/renderer/PinnedTabs.test.tsx`). Check shortcut lookups and source reads in `tests/main/sites/index.test.ts`.
  Inline Orbit links resolve displayed names locally and measure visible draft lines only.
  Count reads and ranges in `tests/renderer/InlineNames.test.tsx` and `tests/renderer/InlineOrbitLink.test.tsx`.
  Session links missing from the board defer their lookup while hidden (`tests/renderer/Markdown.test.tsx`).
  Grouping agent cards does not reread providers. Only the affected Agents card updates when turn coverage or usage arrives (`tests/main/hours.test.ts`,
  `tests/renderer/AgentPortfolio.test.tsx`).
  Reviewed preferences refresh only the affected editors. Unchanged schedules stay idle and muted alerts
  skip session titles (`tests/renderer/TrackerSettings.test.tsx`, `tests/renderer/SettingsPage.test.tsx`, `tests/main/ipc.test.ts`, `tests/main/notices.test.ts`).
  Feature search and agent requirements skip unchanged work. Count reads and lookups in
  `tests/renderer/SearchCapabilities.test.tsx`, `tests/renderer/SupportedFeatures.test.tsx`,
  `tests/renderer/ManagedRunControls.test.tsx` and `tests/renderer/PluginSettings.test.tsx`.
  The portfolio defers changes while hidden, skips unchanged jobs and refreshes only the repaired agent (`tests/renderer/Agents.test.tsx`).
  Composer proposal updates reuse loaded drafts (`tests/renderer/ManagedScheduleCard.test.tsx`).
  Export and revision history retain pending run edits and suspend automatic inspector reads (`tests/renderer/ManagedAgents.test.tsx`).
  The Agents count and bell share a status read and skip accounting outside Agents
  (`tests/renderer/Agents.test.tsx`, `tests/main/managedRuns.test.ts`).
  The Mac pairing mark stops while its window is hidden and resumes once per return
  (`tests/main/mobile/PairingTests.swift`).
  The Home sky stops behind another view or a hidden window and draws a still scene for reduced motion
  (`tests/renderer/HomeSky.test.tsx`).
  Workday and hour edits update the ratio without scanning sessions. A time zone change can move the week boundary
  (`tests/main/hours.test.ts`, `tests/renderer/useBridgeRead.test.tsx`,
  `tests/renderer/RatioChip.test.tsx`).
  Reopening a plugin checks its saved provider first. Count probes and closed sessions in
  `tests/main/plugins/connections.test.ts`.
  Plugin card subscriptions wake on changes without reading rows while waiting. Count projected families,
  snapshots and provider reads in `tests/main/plugins/cardProjection.test.ts` and `tests/main/plugins/projects.test.ts`.
  Named plugin changes visit affected families. Count row visits, receipts, move bytes and order recovery in
  `tests/main/plugins/projects.test.ts`, `tests/main/plugins/cardProjection.test.ts` and `tests/renderer/PluginSurface.test.tsx`.
  Plugin tab cache writes read neither providers nor session rows and schedule no expiry timer.
  `tests/main/plugins/projects.test.ts`, `tests/main/plugins/viewCache.test.ts`.
  Managed connector discovery suspends status reads while hidden (`tests/main/plugins/claudeSession.test.ts`).
  Plugin update checks pause while hidden and share one release listing per repository and access mode.
  `tests/main/plugins/updates.test.ts`, `tests/renderer/quietUpdates.test.tsx`, `tests/main/tickets/refresh.test.ts`, `tests/main/usage/service.test.ts`,
  `tests/main/terminal/ptyHost.test.ts`, `tests/renderer/Previews.test.tsx`.
- **Scans and history reads stop at what changed.** A file event refreshes that file, a history read stops at the
  stored mark, git reads are shared by every folder of one worktree, and the Codex watcher reads only threads that
  are active. At quit it checks one turn header per missed outcome, only for turns handed off at disconnect
  (`tests/main/keeper/codexWatch.test.ts`). `tests/main/outside/watcher.test.ts`, `tests/main/providers/history.test.ts`,
  `tests/main/git/progress.test.ts`, `tests/main/store/agentTurns.test.ts`, `tests/main/keeper/codexWatchIdle.test.ts`.
  Connector discovery uses the requesting session only and starts no new provider process. Changes to the provider
  inventory add no Orbit startup text or ordinary follow-up reads (`tests/main/sessionTools/connectorDiscovery.test.ts`,
  `tests/main/providers/codex.connectors.test.ts`, `tests/main/providers/claude.connectors.test.ts`).
  Message search indexes new messages with their events. The initial fill pauses while hidden and resumes at its
  saved position. Fully indexed queries read only displayed excerpts. Short words are checked in cancellable
  batches of candidates (tests/main/outside/sessionSearch.test.ts).
  Folder search intersects postings with run membership. Palette ranking and excerpt reads yield between
  batches. Hours selects recent records before grouping. Count candidates, excerpts and reads in
  `tests/main/outside/sessionSearch.test.ts`, `tests/main/ipc.test.ts` and `tests/main/store/agentTurns.test.ts`.
  Archive scans seek in pages of 100. Rollout discovery shares directory listings within a pass. Waiting checks
  read the verified completed turn. Count rows, listings and returned items in `tests/main/outside/watcher.test.ts`,
  `tests/main/providers/rollout.test.ts` and `tests/main/providers/history.test.ts`.
  A handoff by link skips title search. A handoff by title checks the index at authorization and dispatch.
  `tests/main/sessionTools/handoffs.test.ts`.
  A compact Linear receipt waits at the saved offset without rereading the record. Count bytes across a restart
  and a later lookup in `tests/main/tickets/scan.test.ts`. Agents read linked tickets by session ID and update
  only the affected cards (`tests/renderer/Agents.test.tsx`).
  iPhone Home reads linked tickets only for new or changed sessions (`tests/main/mobile/home.test.ts`).
  Reuse unchanged Home pages, search membership, alert identities, transcript bodies and saved drafts.
  Count work across offsets, polling, new grants and changes in `tests/main/mobile/` with `home.test.ts`,
  `explore.test.ts`, `alerts.test.ts` and `work.test.ts`. Queued follow-ups wake on changes and share one
  expiry alarm (`controls.test.ts`). On the phone, count visible reads, prefix visits, recovery attempts,
  surviving message rows, receipt writes and parked threads in `ReceiptTests.swift`, `TranscriptTests.swift`,
  `SmartAlertsTests.swift` and `ControlsTests.swift`.
  A session ID change reads only matching plugin records. `tests/main/plugins/records.test.ts`.
- **Capability discovery is local.** Only a changed version adds guidance on an eligible delivery.
  Check keyed reads, unchanged messages and recovery in `tests/main/sessionTools/capabilityUpdates.test.ts`.
  Count local lookups, skill reads, provider starts and plugin reads in `tests/main/sessionTools/capabilities.test.ts`,
  `tests/main/skills/catalog.test.ts`, `tests/main/sites/mcp/reader.test.ts` and `tests/main/plugins/discovery.test.ts`.
- **Composer work follows the edit and the destination.** Count Markdown lines, visible decorations and file
  completions in `tests/renderer/composerMarkdown.test.ts`, `tests/renderer/SessionComposer.test.tsx` and
  `tests/renderer/SlashMenu.test.tsx`. Recheck draft ownership and start acknowledgements in
  `tests/renderer/FolderCheck.test.tsx` and `tests/renderer/ComposerStart.test.tsx`. Preference reads in
  `tests/renderer/useOrbit.test.tsx` follow Settings changes. Folder checks reuse
  unaffected histories (`tests/main/folderMatch.test.ts`). A new provider id patches identified rows
  (`tests/main/rowChanges.test.ts`). Only the watching thread gets first output before the next board batch
  (`tests/main/supervisor.test.ts`, `tests/main/ipc.test.ts`, `tests/renderer/ThreadView.test.tsx`).
  A late native write replaces the preliminary reply once (`tests/main/sessions.test.ts`).
  Verify the external prefix once per ordinary append to detect in-place rewrites before reusing parsed items.
  Count reads of failed turns and recent user prompts in `tests/main/store/runs.test.ts` and
  `tests/main/supervisor.test.ts`, search work in `tests/main/outside/sessionSearch.test.ts`, and appended
  lines in `tests/main/outside/thread/claude.test.ts` and `tests/main/outside/thread/codex.test.ts`.
  iPhone Start checks the offered destination and validates each payload once. Count checks, reads and sends
  in `tests/main/mobile/home.test.ts`, `tests/main/mobile/controls.test.ts`, `tests/main/mobile/skills.test.ts`,
  `tests/main/mobile/strictSteer.test.ts`, `tests/main/mobile/reconnect.test.ts` and `tests/main/mobile/ReceiptTests.swift`.
- **A process start is counted.** Each one costs most of a second on Chad's Mac (see Commands), so work on a timer
  or on every change event shares a start already made or skips it. One alarm covers all pending reminders and idles
  with an empty queue (`tests/main/reminders.test.ts`). Scheduled Slack checks share one reader per slot
  and start no model on quiet checks. `tests/main/git/progress.test.ts`, `tests/main/usage/service.test.ts`,
  `tests/main/managedRuns.test.ts`, `tests/main/managedSlack.test.ts`.
  Check that Copilot reloads revalidate changed approvals and skip unchanged logs in
  `tests/main/providers/copilot.adapter.test.ts`. Empty listings skip the native session query in `tests/main/outside/watcher.test.ts`.
  Copilot quota checks join concurrent reads and defer hidden turn refreshes (`tests/main/usage/service.test.ts`).
  Native session and terminal closure requeue only their own journal (`tests/main/providers/copilot.adapter.test.ts`).
  Open threads pick up late accounting and defer it while hidden (`tests/main/sessions.test.ts`,
  `tests/main/outside/watcher.test.ts`). The journal verifies its prefix before resuming and replaces rewritten totals (`tests/main/cost/scan.test.ts`).
  Copilot reuses its live model and command lists without starting another CLI or injecting skills. Count changes and reads in
  `tests/main/models/service.test.ts` and `tests/main/skills/catalog.test.ts`.
- **A test of these rules counts, it never times.** Renders, reads, requests, queries and process starts are the
  same under any load; a wall-clock assertion fails on this machine for reasons that are not the code's.

A feature that listens to change events, lists sessions or does work on a timer ships with a counting test of its
own, named under its rule above. To see what a branch costs on a large board, run `node --run bench:board` (20,000
generated runs; `ORBIT_BENCH_RUNS` sets the size) for the main process, and
`ORBIT_FIXTURES=1 pnpm build && node scripts/bench-interactions.mjs --busy-home` for the window.
See [renderer startup measurements](docs/renderer-startup.md) before splitting secondary screens.

## Releases

Orbit ships as a signed, notarized Mac app (`com.jinkxed.orbit`, config in `electron-builder.yml`) that updates
itself from `section4-ed/orbit`'s own GitHub Releases (`publish` in `electron-builder.yml`).

The iPhone app and widget live under `native/ios/`. Keep experimental hosts and test fixtures under
`tests/main/mobile/`. Check both targets with `tests/scripts/mobileStage.test.ts`.
The iPhone companion releases separately through App Store Connect. Use the maintainer’s iOS release workflow
and the [iPhone archive guide](tests/main/mobile/README.md#stage-for-an-archive) when preparing an iOS release.
The automatic release tick below ships the Mac app only.

- `pnpm release [patch|minor|major]` (default patch) refuses unless `origin/main`'s tree is local `main`'s (main is
  published), then starts `.github/workflows/release.yml` on origin's repo (read from origin's URL, so a fork releases
  to itself) with that bump. It tags nothing and cannot name the version: the run does both. Once it has a runner it
  checks out origin's `main` as it stands then, takes the next version (origin's highest `vX.Y.Z` tag raised by the bump, or
  `package.json`'s version when there is no tag), stamps it, builds, signs, notarizes, verifies the signature and
  notarization, then publishes the dmg, zip, blockmap and `latest-mac.yml` as a GitHub Release here, creating the tag
  with it on the commit it built. The notes are the ship summaries of the public commits since the previous published
  release, less `--internal` and docs-only ships (`scripts/release-notes.mjs <tag>` prints a past release's, after
  `git fetch --tags origin`); a release with none says "Behind-the-scenes fixes and improvements." Before packaging,
  the build writes every published release's notes and its own to `out/release-notes.json`
  (`scripts/release-history.mjs <version> <commit>`), which the app shows in its bell and in Settings > Release notes:
  the same lines as each GitHub Release, since both read them from `scripts/changeNotes.mjs`, each dated as its GitHub
  Release is (the UTC day it was published; the one being built by its build day).
  A summary published before ship checked them is rewritten (or left out, as `null`) by its public commit's SHA in
  `scripts/release-note-rewrites.json`, since a published commit never changes. Runners are
  free because the repo is public; its logs are public, so nothing secret may be printed by the build. The version
  lives only in the tag: nothing is committed for a release.
- A run that publishes nothing (it failed, was cancelled, never got a runner, or was replaced while it waited: the
  queue holds one running and one pending release) leaves no tag and uses up no version. For a patch run nothing is
  lost: the next tick starts one that builds main's head. A minor or major run that published nothing is run again by
  hand (`pnpm release minor|major`). A patch run whose main head is already released stops before it builds. Tags the
  old tag-first flow left without a release are skipped, never reused. The workflow's header has the reasoning.
- Without the signing secrets (a fork), a real release fails before it builds and publishes nothing; a dry run
  (`dry_run`) needs no secrets and builds an unsigned dmg and zip of `main`, or of the branch or tag in `ref`. Dry runs
  queue apart from releases.
- Every change to more than docs is released, by the release tick (`.github/workflows/release-tick.yml`), not by
  `ship`. The tick runs on every push to origin's `main` (so each ship's publish starts one) and whenever a release
  run ends (the Release workflow's last job starts it, and it waits for that run to finish), and starts a patch release
  when one is due: no release run is queued or running, origin's `main` head is not released, something other than
  Markdown or `docs/` changed since the last published release, and fewer than three runs of that head failed in a
  build step (`node scripts/release-version.mjs due` prints the head when one is due, from any checkout, starting
  nothing). Merges that land while a release runs go out together in the next one, and a run that never got a macOS
  runner is started again when it ends (GitHub ends such a run after about 15 minutes). A run cancelled by hand starts
  no tick, so cancelling stops releases until the next push (or a scheduled tick). Nothing depends on its
  10-minute schedule, which GitHub never fired here (see the workflow header). No one needs to ask Chad first, and there is nothing to run by
  hand: if a change is not released within half an hour of its ship, read the tick's and the Release workflow's runs
  (`gh run list -R section4-ed/orbit`). After three build failures on one head, fix it on `main` (the new head starts
  again) or run `pnpm release`. Minor and major bumps (`pnpm release minor|major`) follow Chad's word.
- The Developer ID certificate lives only in the workflow's secrets: no keychain holds a signing identity, and local
  builds (`pnpm package:local`) are ad hoc. `node scripts/release-secrets.mjs` turns Apple's certificate, the private
  key in `~/.orbit-signing` (owner-only) and the App Store Connect API key into those secrets on origin's repo (or
  `--repo owner/name`), then deletes the key.
  Renewal starts from a new key and CSR, uploaded to Apple for a new certificate:

  ```sh
  openssl genrsa -out ~/.orbit-signing/developer-id.key 2048
  openssl req -new -key ~/.orbit-signing/developer-id.key -out ~/.orbit-signing/developer-id.csr -subj "/emailAddress=<apple id>/CN=Chad Upton/C=US"
  ```
- A release build must sign (`forceCodeSigning`), and needs macOS 26 (the speech helper's floor).
- Orbit's data lives in `~/Library/Application Support/Orbit/Data` (dev and packaged alike). Orbit never reads
  `~/Documents` at launch: an old `~/Documents/orbit` moves there once with `pnpm move-data-root`, run with Orbit quit
  (it refuses while either database is open, or when the new root already exists; `pnpm move-data-root --replace`
  sets that folder aside as `replaced-data-<time>` beside it, never deleting it). Orbit asks for no folder
  access up front: macOS asks when a session first touches a protected folder, using the usage strings in
  `electron-builder.yml`.

## Lifecycle of a change

A change is done when it is merged into `main` and its worktree and branch are gone. Until then it is
unfinished, whatever state the code is in. `scripts/worktree.mjs` runs each step.

1. **Start in a worktree.** Never edit in the main checkout, however small the change: several agent
   sessions run against this repo at once and share it.

   ```sh
   node scripts/worktree.mjs new <slug>      # .claude/worktrees/<slug> on claude/<slug> from local main, deps installed
   ```

2. **Build and verify** in the worktree: `pnpm typecheck && node --run test` green, plus the real behavior
   exercised (for UI, run the app and look at it). Pick up newer `main` with `git merge main`, not a rebase.

3. **Pass the quality gate** on the final diff (`git diff main...HEAD`), in this order:
   - **Simplify pass** for reuse, simplification, efficiency and altitude. Apply the fixes, then re-verify
     the target behavior: a cleanup that reverts the fix is a regression.
   - **Correctness review.** Fix every confirmed finding. A finding that is really a product or architecture
     decision goes to Chad instead of looping. The review checks the diff against the Performance rules above.
   - Any later change (a fix, a scope change, a `git merge main` that needed conflict resolution) means both
     passes run again on what will actually merge.

4. **Ship** as soon as the gate is clear, without asking, unless the branch would ship a product decision
   Chad has not made. Chad does not approve merges here; a finished branch waiting on him is a stall.

   ```sh
   node scripts/worktree.mjs ship <slug> "<what it does>"              # something a person using Orbit can see or use
   node scripts/worktree.mjs ship <slug> --internal "<what it does>"   # nothing they can see or use
   ```

   This merges `--no-ff` into `main`, publishes it to `origin` as one squashed commit (best effort; see the top of this
   file), removes the worktree, deletes the branch, stops any parentless process the worktree left running, prints
   `git worktree list`, and runs `pnpm codex:tidy` (best effort: a failed tidy only says so). It starts no release (see
   Releases). It refuses, before touching `main`, when the summary is not a release note (below), when the worktree
   has uncommitted changes, when a process still runs inside it (stop your dev servers and watchers), or when `main` has moved since your
   last `git merge main`. That last check means the merged tree is exactly the tree you verified, so there is
   no second test run on `main`. Ship holds a lock on `main` from that check through its publish (as
   `publish` does), so a ship started meanwhile waits, saying so, then checks `main` itself. The lock ends with the run
   holding it, however it ends: never delete `.git/orbit-main-mutex`. The main checkout may hold another session's
   uncommitted edits; leave them alone (never stash, reset, commit or overwrite them). If git refuses the merge because
   of them, tell Chad.

   The summary is the public commit's message on GitHub and the release note people using Orbit read, in the app's
   bell, in Settings > Release notes and on the GitHub Release. Write it for them: one or two short sentences, at most
   200 characters, saying what they can now see or use, with no tool names, paths, commands or ticket ids, and no em
   dashes (ship refuses a longer one, a third sentence or an em dash). Ship with `--internal` when nothing changes for
   them (tests, refactors, tooling, CI): the merge commit and the public commit end with a `Release-note: none`
   paragraph and the notes leave it out. A docs-only change is left out without it.

   Report the merge commit and the `git worktree list` output.

## Keeping the tree clean

- **Session start:** run `node scripts/worktree.mjs clean`. It removes every worktree and branch already
  merged into `main`, keeps anything unmerged, freshly created, dirty, or in use, and stops the parentless processes
  that worktrees removed earlier left running. Mention what it kept and what it stopped.
- **Subagent worktrees** follow the same lifecycle: merge the result into the parent branch, then remove the
  worktree and branch when that task ends.
- **Processes you start** end with the turn that started them: a dev or preview server, a probe, a watcher, anything
  put in the background. Stop each one and check with `ps` that it is gone before you report. Never start CPU-burning
  loops to put a test under load: the machine is shared by every session, and the slow process starts that make tests
  time out here come from the endpoint-security agent, not from CPU. `clean` and `ship` stop the parentless processes
  a removed worktree left behind when their command line names a path inside it; they cannot find anything else (one
  started from `/tmp`, a bare `node -e`, one whose worktree is still there).
- **Abandoned work** (Chad redirected, or the approach was dropped) is not parked. Confirm with Chad once
  that nothing on it is wanted, then `git worktree remove` it and `git branch -D` the branch.
