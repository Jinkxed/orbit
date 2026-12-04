# Agents view: exploration (TOOL-68)

Chad's ask (2026-12-04): explore showing every agentic process (agents, managed agents, scheduled tasks and the like)
across all providers in one unified tab, with the same kind of support sessions and threads already get. The aim is to
*see* everything in one place. Orbit should not rebuild what the native apps already do.

This is research, not a design. Three read-only research passes (one per provider) checked the official docs, the
installed CLIs and the local stores on Chad's Mac. The key on-disk claims were then spot-checked by hand. Tags:
**[disk]** verified on disk, **[docs]** verified in current docs, **[protocol]** verified in the Codex app-server
schema, **[inf]** inferred. Versions seen: Claude Code 2.1.319, codex-cli 0.173.0-alpha.4.1 (ChatGPT app 26.1123),
agy 1.5.24.

## What "agents" turns out to mean

Everything found falls into three kinds:

1. **Standing agents**: a definition that runs on its own, again and again. Examples are Claude desktop scheduled
   tasks, Claude cloud routines and Codex app automations. Each one has a name, a schedule, an on/off state, a last run,
   a next run, and runs that are each a session.
   - **Gap:** the Board has no place for these. Orbit hides Claude's scheduled runs on purpose (`scheduled` in
     `outside/sources/claude.ts`, hidden in `outside/watcher.ts`), so a run that stops to wait on Chad shows nowhere
     [disk, inf].
2. **Cloud runs**: one-off async work running on someone else's machine. Examples are Codex Cloud tasks and Claude
   cloud sessions (`claude --cloud`).
   - **Gap:** nothing in Orbit shows them.
3. **Spawned children**: work a session starts for itself. Examples are subagents, background agents, loops, dynamic
   workflows, Codex sub-agent threads and agy subagents.
   - **Gap:** none at the tab level. The child-sessions spec (2026-11-30) already folds these under their parent's
     card, and the remaining gaps are parity on cards (see the end of this doc).

What Chad actually runs unattended today [disk]:

- one enabled Claude desktop scheduled task (weekday mornings, 13 runs);
- Claude cloud routines, managed through RemoteTrigger calls in 5 sessions;
- many in-session children: 2,525 Claude subagent transcripts, dynamic workflows in 5 sessions, and 243 Codex
  `thread_spawn` sub-agents. The child-sessions spec counted none of the last kind on 2026-11-30.

He has no Codex automations, no Codex Cloud tasks, no use of agy outside Orbit, no Antigravity desktop app, no Jules,
and no `claude --bg` agent view.

## Recommendation and decisions for Chad

**Recommended shape (approach A):** an **Agents** tab beside Board and For You. It renders one general record, the
*standing agent*:

```
{ provider, name, schedule (none for a cloud run), enabled, last run (result, link), next run,
  open target, freshness: live | as of <time> | unreadable }
```

Each provider adds a source that emits these records, and the tab never branches on provider. The record keeps the tab
honest about what Orbit knows:

- **live**: Orbit reads a local file it can watch.
- **as of <time>**: Orbit only knows what a session last saw.
- **unreadable**: the source's shape changed, so the tab says so instead of going quiet.

The tab has three sections, and each hides itself when it has nothing to show:

- **Scheduled**: standing agents.
- **In the cloud**: cloud runs.
- **Running now**: every live background job and workflow across sessions, read from what the Board already holds.

Why this is not bloat: the native apps each show only their own provider. What Orbit adds is the cross-provider list,
the freshness label, and the jump into the run's thread. Everything else is the native app's, reached through **Open**,
which reuses the `claude://` and `codex://` links Orbit already builds.

```
Agents
──────────────────────────────────────────────────────────────────────────
Scheduled
  [Claude] Morning brief          Weekdays 6:30   On      Last: today 6:30 ✓    Next: Mon 6:30   Open
  [Claude] Weekly report          Fridays 8:00    On      Last: Fri ✗ failed     as of 2h ago     Open
  [Codex]  Dependency sweep       Daily 9:00      Paused  Last: Tue ✓                              Open
     ▸ runs: today 6:30 ✓ · yesterday 6:30 ✓ · Tue 6:30 needs you
In the cloud
  [Codex]  Fix flaky retry test   Running 12m     orbit env                                       Open
Running now
  [Claude] Gate review workflow   3 of 5 agents   in "TOOL-66 perf pass"                          Go to session
  [Codex]  2 sub-agents           exploring       in "Release notes"                              Go to session
```

(The names in the sketch are placeholders.)

Rejected:

- **B, a process monitor for everything non-interactive.** It means thousands of rows (2,525 subagents, 694 Codex
  guardian threads), and it undoes the 2026-11-30 decision to keep subagents off.
- **C, no tab: scheduled definitions as Board cards.** A definition has no turn status, so it does not fit the Board's
  columns, and it is not the single place Chad asked for.

Non-goals: creating, editing, pausing or running schedules (the native apps own these and expose no contract for it);
writing any app's database; showing finished subagents; scraping app caches.

### Decisions

1. **Shape: A, B or C?** Recommend **A**.
2. **What freshness is acceptable for Claude cloud routines?** No local file holds them, so the options are:
   - (a) **as of**: use the RemoteTrigger results already in session transcripts, plus a link to
     `claude.ai/code/routines`. This needs no new auth, but it is only as fresh as the last session that listed them.
   - (b) **live, borrowed credentials**: call the undocumented `v1/code/triggers` endpoint with the Claude CLI's
     claude.ai login. This works on an unsupported surface.
   - (c) **live, model-driven**: Orbit runs a small Claude turn that calls RemoteTrigger `list`. This is supported, but
     it spends tokens on every refresh.
   - Recommend **(a)**, with (c) as the upgrade if staleness bites.
3. **Should an unattended session that waits on Chad reach Needs you?** This is a Board rule, not part of the tab. It
   covers a scheduled run that stops for input, which is silent everywhere in Orbit today. Recommend **yes**: the run's
   own session card shows in Needs you, and finished runs stay hidden.
4. **Is anything worth a new connector?** The candidates are Managed Agents (Console API key), ChatGPT web scheduled
   tasks and agent mode (no documented API), and a live Claude cloud-session list. Recommend **none** for now.

My calls, open to correction:

- **Reading undocumented local stores read-only is fine.** Orbit already reads Claude desktop metadata and Codex
  rollouts this way, and a shape change surfaces as **unreadable**.
- **Codex Cloud is fetched when the tab opens, not polled.** Every process start costs time on this Mac, and Chad has
  no Codex Cloud tasks.

## What cannot be done

- **Acting from Orbit.** No provider offers a contract for running, pausing or editing schedules. Orbit can stop only
  what it runs itself.
- **Cloud-only surfaces.** These have no local trace and no CLI listing:
  - Claude cloud routines and cloud sessions;
  - ChatGPT web scheduled tasks, agent mode and Team Tasks;
  - Gemini app scheduled actions.
- **Gemini under the Workspace-only rule.**
  - Antigravity Remote Agents exclude Workspace accounts.
  - Gemini CLI needs a GCP project.
  - Jules does not support Workspace yet.
- **Codex desktop-app threads.** Orbit's app-server cannot reach the app's own stdio server, so live status for those
  threads comes only from tailing their rollouts.

## Capability matrix

"No new auth" means Orbit reads local files or runs the CLI under the login the user already has. That is Orbit's
standing rule: no Orbit-owned connectors. These are out of scope and omitted from the tables: Claude agent teams
(unused), Cowork scheduled tasks (inactive since 2026-09-17), GitHub Actions, and `@codex review`.

### Claude

| Surface | State lives in | Status Orbit can read | Open natively | New auth? | Orbit today |
|---|---|---|---|---|---|
| Desktop scheduled tasks | `claude-code-sessions/<acct>/<org>/scheduled-tasks.json` (`displayName, cronExpression, enabled, lastRunAt, lastScheduledFor, cwd`; top-level `recordedSkips`); prompt in `~/.claude/scheduled-tasks/<name>/SKILL.md`; each run is a desktop session tagged `scheduledTaskId` [disk] | enabled, last run, skips; the latest run's needs-input | latest run via `claude://code/continue`; no link to the Scheduled page [disk] | no | runs hidden |
| Cloud routines | cloud only; no CLI subcommand [docs, `--help`] | `enabled, next_run_at, last_run{status, failure_reason}`, seen only in RemoteTrigger results [disk] | each run's `url` | yes, for a live list (Decision 2) | no |
| Cloud sessions (`--cloud`) | cloud only; no read-only list, only the interactive `--teleport` picker [docs] | none | `claude.ai/code/<id>` | yes, for a list | no |
| Remote Control mirror | `bridgeSessionIds` in desktop metadata [disk] | n/a | `claude.ai/code/session_…` [inf] | no | no |
| Dynamic workflows | `<proj>/<sid>/workflows/wf_*.json` (`status, phases, agentCount, workflowProgress`) [disk] | yes | via parent | no | **not shown** |
| Background agents, shells, `/loop`, CronCreate | parent transcript [disk] | running | via parent | no | jobs on cards |
| Subagents (Agent tool) | `<proj>/<sid>/subagents/` [disk] | `finished` | via parent | no | off the Board by decision |
| Agent view (`claude --bg`) | `claude agents --json --all` [docs] | `working/blocked/done/failed/stopped`, `waitingFor` | `claude attach` | no | no (unused) |
| Managed Agents (API) | `/v1/agents`, `/v1/sessions` [docs] | yes | Console | **API key** | no |

### Codex

The ChatGPT desktop app is the Codex app. Orbit's checked-in app-server protocol is identical to
`generate-ts --experimental` from the installed binary [protocol]. That protocol has no automation, scheduled-task or
cloud-task methods.

| Surface | State lives in | Status Orbit can read | Open natively | New auth? | Orbit today |
|---|---|---|---|---|---|
| Sub-agents (`thread_spawn`) | `thread/list` with `sourceKinds: ["subAgentThreadSpawn"]` and `parentThreadId` [protocol] | `Thread.status` only for threads Orbit's server loaded; otherwise rollout tailing | `codex://threads/<id>` | no | not listed |
| `/review`, `exec` runs | same, with `subAgentReview` and `exec` [protocol] | same | `codex://threads/<id>` | no | not listed |
| Goals (`/goal`) | `thread/goal/get`, `thread/goal/updated` [protocol] | active/paused/blocked/limited/complete | thread link | no | no |
| Codex Cloud tasks | `codex cloud list --json` under Chad's login; it ran and returned `{"tasks": []}` [disk, docs] | `status, updated_at, attempt_total, is_review` | `url` field | no | no |
| App automations ("Scheduled") | `~/.codex/sqlite/codex.db` `automations` (`name, status, rrule, next_run_at, last_run_at`) and `automation_runs` (`thread_id, status, read_at`); 0 rows [disk] | yes | `codex://automations`; each run's `codex://threads/<id>` [docs] | no (undocumented store) | no |
| ChatGPT web scheduled tasks, agent mode, Team Tasks | cloud only [docs] | none | chatgpt.com | **yes**, with no documented API | no |

Guardian and compact threads (694 guardian rows) are internal noise and stay hidden.

### Gemini (Antigravity)

| Surface | State lives in | Status Orbit can read | Open natively | New auth? | Orbit today |
|---|---|---|---|---|---|
| agy conversations, including ones started outside Orbit | `~/.gemini/antigravity-cli/conversation_summaries.db` (`status` as `CASCADE_RUN_STATUS_*`, `parent_conversation_id`, `nesting_depth`, `not_fully_idle`, `killed`); `presence/<id>.lock` marks one open in a live process [disk, inf] | yes | no app link; `agy -r <id>` | no | only Orbit-run sessions |
| agy subagents / swarm workers | same database, as child rows [docs]; Chad has none yet [disk] | running/done/error/killed [docs] | via parent | no | no |
| `/schedule` timers, background tasks | inside the owning conversation [docs] | `not_fully_idle` only | via conversation | no | no |
| Antigravity app automations (sidecars) | `~/.gemini/config/sidecars/<id>/sidecar.json` [docs]; app not installed [disk] | logs | app-internal | no | n/a |

## Parity fixes on cards (separate from this ask)

These came up during the research. They improve the Board on their own, and the tab's **Running now** section would
show them too:

1. A running Claude dynamic workflow shows as a background job, the way background agents already do.
2. Running Codex `thread_spawn` sub-agents show as jobs on the parent card.
3. agy children fold under their parent. This has low value until Chad uses agy outside Orbit.
