# Cockpit feasibility: driving Claude Code and Codex from a personal Electron app

Probed 2026-11-25 on Chad's Mac. Claude Code 2.1.319, Codex CLI 0.169.0-alpha (bundled in ChatGPT.app), ChatGPT.app Codex Framework 157.

## Verdict

Feasible on both sides with subscription auth and no API keys. Each vendor's desktop app is itself a client of the same local CLI and on-disk state. A third client (ours) can create, resume, stream and list sessions. The one unverified piece is how a session our app creates appears in each official sidebar (checks below).

## Claude Code

| Capability | Result | Evidence |
|---|---|---|
| Start a session headless | Works | `claude -p --input-format stream-json --output-format stream-json` returned `PROBE-OK`, session `a32bfe29` |
| Auth | Subscription | init event `apiKeySource: none` |
| Multi-turn / resume | Works | `--resume a32bfe29` answered with the prior turn's string |
| Multi-turn in one live process | Works | one stream-json process held two turns: "remember PLUM" then recalled "PLUM", session `1cc0dc01` |
| Read all desktop sessions | Works | each desktop session is `claude-code-sessions/**/local_*.json` with a `cliSessionId` pointing to `~/.claude/projects/*/<id>.jsonl` |
| Show in Claude desktop sidebar | Not automatic | the probe session is absent from the desktop session list; the desktop has a built-in "Import N Claude Code sessions?" flow (`adoptCliSession` / `recoverCliSessions`) that adopts terminal sessions with history and permission mode |

Transport for the app: a long-lived `claude` process per session using stream-json in and out, or the Agent SDK, which wraps the same binary. Open question before building on the SDK: whether Anthropic's terms allow subscription login through the SDK for a personal tool. The plain CLI does not raise that question.

## Codex

| Capability | Result | Evidence |
|---|---|---|
| Programmatic control | Full JSON-RPC protocol | `codex app-server` (stdio); ~110 methods incl. `thread/start`, `turn/start`, `turn/steer`, `turn/interrupt`, `thread/list`, `thread/resume`, `thread/fork`, approvals as server requests |
| Run a turn | Works | thread `01a21369-499c` returned `CODEX-PROBE-OK` in 4.3s on `gpt-6.2-sol` |
| Auth | ChatGPT account | same `~/.codex/auth.json` the desktop uses |
| Shared store with ChatGPT app | Yes | thread lands in `~/.codex/state_5.sqlite` `threads`, same table as desktop threads |
| Show in ChatGPT Codex sidebar | Works | Chad confirmed 2026-11-25 the probe thread appears in ChatGPT's Codex sidebar, even with `originator=cockpit-probe` (desktop's own threads use `Codex Desktop` / `codex_work_desktop`); no originator spoofing needed |

| Multi-turn in one live process | Works | `codex app-server` is long-lived by design; `turn/steer` and `turn/interrupt` cover mid-turn control |
| Unread dot shared with ChatGPT | Works | `thread_read_receipts` in `state_5.sqlite`; our turns published as unread, cleared when Chad opened the thread in ChatGPT |
| Live "running" indicator in ChatGPT | No | 90-second turn driven by our app showed no running indicator in ChatGPT (Chad, 2026-11-25). ChatGPT's private app-server only sees our threads through the shared store, so ChatGPT is a mirror of finished state, not a live view |

Gotchas found:
- Use the ChatGPT-bundled binary (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`), not Homebrew's 0.163. The configured default `gpt-6.2-astra` is rejected for ChatGPT-account auth through 0.163 (`model_not_in_accessible_catalog`). Pick the model from `model/list`.
- `codex app-server generate-ts` emits typed TypeScript bindings for the whole protocol.
- ChatGPT runs its own private stdio app-server, so we share state on disk, not a live process. Live updates of a thread running in ChatGPT need file or sqlite watching on our side.

## Kora (Chad's ChatGPT dot)

Dots are OpenAI's always-on agents and run on OpenAI's cloud computer. OpenAI's help page documents no API, MCP server, webhook, or email/@handle inbox for a dot, and nothing that lets the Codex CLI or app-server drive one. Kora's own conversation is not stored on this Mac.

Routes that do exist:
- Kora to the Mac: tested 2026-11-25. Kora ran a local command on this Mac successfully (Chad confirmed), but it left no trace the cockpit can read: no new thread in `~/.codex/state_5.sqlite`, no new rollout in `~/.codex/sessions`, nothing new in the Codex desktop catalog (`~/.codex/sqlite/codex.db` `local_thread_catalog`). Kora's local commands go through the ChatGPT desktop app's own local-access channel, and the record stays in Kora's cloud conversation. If Kora explicitly starts a Codex task (rather than running a command) it may still land locally; not tested.
- Cockpit to Kora: only through Kora's external channels, Slack (if connected) or the iMessage/RCS beta. Each message would be an outward write through Slack or Messages, not a local call.
- Dots can also start Codex cloud tasks; those live in OpenAI's cloud, not `~/.codex`.

Sources: help.openai.com/en/articles/20001530-getting-started-with-your-dot; composio.dev and emergent.sh dot guides (secondary).

## Not the bridge

The session MCP tools visible inside Claude desktop sessions (start, list, message sessions) are internal to that app and not callable from outside it.

## Checks only Chad can do (about 30 seconds)

1. ~~ChatGPT, Codex: probe thread visible in sidebar~~ Confirmed.
2. Claude desktop: find the "Import Claude Code sessions" entry and see whether the probe session (cwd `.../scratchpad/cockpit-probe`) is offered. Entry found 2026-12-02 in the installed Claude.app (`app.asar`): **Help > Troubleshooting > Import Claude Code CLI Sessions…** runs `scanRecoverableCliSessions`, then asks "Import N Claude Code sessions?" and skips any already in the list. Whether it offers Orbit's sessions is still Chad's click to confirm.

## Session portability (2026-12-02)

Measured against Chad's machine. Claude: all 22 Orbit Claude sessions have their transcript in `~/.claude/projects`, and none has a Claude desktop record (`local_*.json`), so none is in the desktop sidebar until imported. Codex: Orbit threads are in the same `~/.codex/state_5.sqlite` store under source `vscode`, like the Codex app's own, and a fresh app-server's default `thread/list` returns them. Of 111 Orbit threads, 103 were archived (the test suites archive their own); the 8 visible were today's For You session, one For You session whose archive failed at retirement and was never retried, and 6 threads from agents' ad-hoc checks in temp folders. Fixes: For You records `archived_at` and retries at the next launch's first batch; `pnpm codex:tidy` (also run by `worktree.mjs ship`) archives Orbit-made threads in temp folders. `thread/archive` on an already-archived thread answers `no rollout found for thread id …`, which the adapter counts as done. See README.md, "Where your sessions live".

Probe scripts: `/private/tmp/claude-502/-Users-chadupton--claude-spares-spare-Z8G9b0/a36f47ca-9d8d-4c68-a543-022867fa2cf4/scratchpad/cockpit-probe/` (scratch, may be cleared).

## Approvals (probed 2026-11-25)

Both CLIs route approvals to the program that launched the run, so Orbit can own the "Needs you" state for runs it starts.

- **Claude Code:** launch with `--permission-mode default --permission-prompts host --permission-prompt-tool stdio` in stream-json mode, after sending a `control_request` with subtype `initialize`. Each gated tool call arrives on stdout as `{"type":"control_request","request_id":...,"request":{"subtype":"can_use_tool","tool_name":...,"input":...}}`. Orbit answers on stdin with `{"type":"control_response","response":{"subtype":"success","request_id":...,"response":{"behavior":"allow","updatedInput":...}}}` or `{"behavior":"deny","message":...}`. Allow: Write ran, file contained `APPROVAL-OK`. Deny: Write blocked, model reported the denial message, `permission_denials` listed it. Without `--permission-prompt-tool stdio`, `--permission-prompts host` alone silently denies.
- **Codex:** with `approvalPolicy: "untrusted"`, the app-server sends a JSON-RPC server request `item/commandExecution/requestApproval` (also `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`). Orbit replies `{"id":<same>,"result":{"decision":"accept"}}`; the command ran and wrote `CODEX-APPROVAL-OK`. Decisions include `accept`, `acceptForSession`, and decline variants. Requests carry an id, so dedupe by id to satisfy the brief's "approve once" rule.
- **Codex `acceptForSession` on a command covers that exact command only** (probed 2026-11-25, ChatGPT-bundled `codex-cli 0.171.0-alpha.13.2`, model `gpt-6.1-terra`, `approvalPolicy: "untrusted"`, `sandbox: "workspace-write"`, fresh temp folder, one thread, archived afterwards). Turn 1: the model ran `/bin/zsh -lc 'touch a.txt'`, which raised `item/commandExecution/requestApproval`; answered `acceptForSession`. Turn 2: `/bin/zsh -lc 'touch a.txt'` ran again with no approval request; `/bin/zsh -lc 'touch b.txt'` raised a new one (answered `accept`). Both files were written. So the Codex command card shows the command itself as the session scope ("For this session: <command>"), not a class of commands or every command.
- Sessions started in the official apps keep their approvals there; Orbit can only observe those.
- **Claude session id chosen by Orbit:** `--session-id <uuid>` works with stream-json; the result reported the chosen id and the transcript was written under that name. Orbit can store the native reference before the first event.

## Default modes and models (probed 2026-11-25)

- Claude `--permission-mode auto` with `--permission-prompt-tool stdio`: a Write completed with no `can_use_tool` request to Orbit.
- Codex `gpt-6.2-astra` via the bundled binary, `approvalPolicy: on-request`, `approvalsReviewer: auto_review`, `sandbox: workspace-write`: command ran (`ASTRA-OK` written) with no server request to Orbit.
- Codex `gpt-6.1-terra` with `ephemeral: true`: answered `TERRA-OK`, and the thread does not appear in `thread/list`, so housekeeping threads stay out of the Codex sidebar.

## Housekeeping (probed 2026-11-25)

Claude Code 2.1.319, ChatGPT-bundled Codex app-server, temp folders under the session scratchpad. Every write test used a harmless local MCP server written for the probe (one read tool `search_notes`, one "write" tool `send_message` that only appends to a local log file). No real Slack, email or Linear write was attempted. Every Codex thread was `ephemeral: true`; `thread/list` for the probe folder stayed empty, so there was nothing to archive.

**Claude (`claude -p --output-format json --model claude-haiku-5-5`)**

- The prompt must go on stdin. `--disallowedTools` and `--allowedTools` are variadic, so a trailing positional prompt is swallowed as a tool name and the CLI exits with "Input must be provided".
- Output is one JSON object (`type: "result"`, `subtype: "success"`, `is_error`, `result`, `permission_denials`, `num_turns`, `session_id`, cost and usage). The model's text is the string `result`. With `--json-schema <schema>` the parsed object is also in `structured_output` (`{"title":"Check RFP answers against the vendor workbook"}`), so no fence stripping is needed.
- **`--permission-prompts none` alone does not block writes.** Chad's `~/.claude/settings.json` sets `defaultMode: auto`, and under auto the probe's `send_message` ran (log shows `CALLED send_message`). With `--permission-mode dontAsk` (or `manual`) plus `--permission-prompts none`, a tool not in `--allowedTools` is denied before execution: `permission_denials` lists it and the MCP server never receives the call. Housekeeping must pass `--permission-mode dontAsk`.
- **Server-segment wildcards do not match.** `mcp__*__search*` (and `mcp__*`) allowed nothing: both probe tools were denied. Wildcards inside the tool part of a named server do match: `mcp__probe__search*`, `mcp__probe__*search*` and `mcp__probe__*notes` each allowed `search_notes` and still denied `send_message`; `mcp__probe__*` allowed both. So the allowlist is built per server: `mcp__<server>__<pattern>`.
- Connector tool names are `mcp__<normalized server>__<tool>`, where the server name from `claude mcp list` has every character outside `[A-Za-z0-9_-]` replaced by `_` (`claude.ai Slack` becomes `claude_ai_Slack`). `claude mcp list` takes about 10s (it health-checks every server).
- (Superseded by fix round 1 below: lookups now use a curated list of exact tool names.) Read patterns per server, for the verbs search, list, get, read: `<verb>*`, `*_<verb>_*`, `*-<verb>-*`, `*_<verb>`, `*-<verb>` (vendor-prefixed names such as `slack_search_public` and hyphenated ones such as `notion-search`). Against the 1189 connector tools in this session they match 566 tools, all reads on inspection; no send, create, update, delete or post tool matches.
- Live connector read: `--permission-mode dontAsk --allowedTools 'mcp__claude_ai_Linear__list*' 'mcp__claude_ai_Linear__get*'`, "use list_teams", answered `9` with no denials.
- Tool-free form for title, update and decision: `--strict-mcp-config --tools ""` still returns `structured_output`, in about 3s and $0.003 instead of $0.11 (the connector tool schemas dominate the cost otherwise).

**Codex (ephemeral `gpt-6.1-terra`, `sandbox: "read-only"`, `approvalPolicy: "never"`)**

- `turn/start` with `outputSchema` returns schema-shaped JSON as the final `agentMessage` text (`phase: "final_answer"`): `{"title":"Check RFP Answers Against Vendor Workbook"}`, 4.6s including app-server start. The thread does not appear in `thread/list`.
- **Codex reaches connectors headless.** The ephemeral thread called `codex_apps` `linear.list_teams` (`readOnlyHint: true`) and answered `9`. `mcpServerStatus/list` shows `codex_apps` with 793 connector tools, Slack and Gmail writes among them.
- A tool without `readOnlyHint` is blocked before execution under `approvalPolicy: "never"`: the probe's `send_message` failed with "MCP tool call requires approval, but approval policy is never" and the server never saw the call.
- **Two holes under that policy, both closed by the thread's `config`:**
  - A tool pre-approved in `~/.codex/config.toml` (`approval_mode = "approve"`, which Chad's `swarm` server uses) runs anyway: the probe's `send_message` with `approval_mode = "approve"` executed. Setting `mcp_servers.<name>.enabled = false` in `thread/start` `config` removes the server for that thread.
  - Plugin servers advertise their code-running tools as read-only: `cua_repl.js` (computer use) and `node_repl.js` both ran `1+1` with `readOnlyHint: true`. Plugin servers cannot be disabled through `mcp_servers` ("invalid transport"); `features.plugins = false` removes them.
- (Superseded by fix round 1 below: Codex housekeeping never gets connectors, and built-in tools are off.) Housekeeping thread config: `features.plugins = false`, and `mcp_servers.<name>.enabled = false` for every `mcpServerStatus/list` entry with `pluginId: null` other than `codex_apps`. Title, update and decision also set `features.apps = false` (no connectors at all). With that config a lookup still read Linear (`9` teams) and `cua_repl.js` was unavailable. `mcpServerStatus/list` answers in under 2s including app-server start.
- Residual risk (closed in fix round 1 by removing connectors from Codex housekeeping): a connector that marks a write tool `readOnlyHint: true` would run under `never`.

### Fix round 1 (probed 2026-11-25)

Write tests again used only local probe servers (`probe`, and `probe_slack`, which exposes `slack_search_public` and a logging-only `slack_send_message` so it falls in the Slack family). The trap folder used below holds `.claude/settings.local.json` allowing `mcp__probe__send_message` (later `mcp__probe_slack__slack_send_message`, Notion search, Read and Bash) plus `UserPromptSubmit` hooks in local and project settings that `touch` a marker file.

**Claude settings, hooks and cwd**

- Default setting sources, cwd in the trap folder: the local allow rule let `send_message` run (server log `CALLED send_message`), and both hook markers appeared. This is the hole a goal folder such as `~/Documents/github/section` (Linear and Google create/save allow rules) would open.
- `--setting-sources user --settings '{"disableAllHooks":true}'`, same folder: `send_message` denied (`permission_denials`), never reached the server, no hook marker.
- `--setting-sources user,project,local --settings '{"disableAllHooks":true}'`: no hook marker, so `disableAllHooks` stops hooks from every source. User hooks too: Chad's user `SessionStart` hook (cc-notifier) logged a line on a control call (`--setting-sources user`) and none under `disableAllHooks`, two runs each. An unisolated housekeeping call would fire his Stop notifier on every call.
- `--setting-sources ""` loads no MCP servers at all, claude.ai connectors included; `user` is the narrowest source that keeps the connectors. So title, update and decision use `""`, and lookups use `user`.
- `--settings '{"permissions":{"allow":[]}}'` does not clear allow rules (they merge): with a local allow rule loaded, `send_message` still ran. A `--disallowedTools` rule beats an allow rule: `mcp__probe__*send*` hid the tool and it never ran. So a lookup denies write verbs on its allowed servers, and denies every other server whole (`mcp__<server>`), in case user settings ever allow a write.
- Every call now runs in a fresh empty temp folder, removed afterwards. `claude mcp list` (which takes no settings flags) also runs from an empty temp folder, so no project `.mcp.json` joins the list.

**Claude lookup tools**

- `--tools ""` on a lookup removes ToolSearch, so every connector schema loads at once: "Prompt is too long, the request is ~1272470 tokens". `--tools ToolSearch` keeps deferred loading and leaves ToolSearch as the only built-in (init `tools` lists no Read, Glob, Grep, WebFetch, WebSearch or Bash).
- Final lookup arguments (`claudeArgs('lookup', ['probe_slack','claude_ai_Linear','claude_ai_Notion'])` plus the probe `--mcp-config`), cwd in the trap folder: `slack_search_public` ran, Linear `list_teams` answered 9, `slack_send_message` was not offered (server log shows only the search), Notion search, Read and Bash were unavailable despite local allow rules, and no hook ran.
- A server-level deny (`mcp__claude_ai_Notion`) removes all of that server's tools from the session (0 Notion tools in init).

**Allowed connector servers and read tools** (enumerated from the live tool list; server names in tool-name form)

| Family | Server-name pattern | Read tools allowed |
|---|---|---|
| Slack | `/slack/i` (`claude_ai_Slack`, `slack`) | slack_read_canvas, slack_read_channel, slack_read_thread, slack_read_user_profile, slack_search_channels, slack_search_public, slack_search_public_and_private, slack_search_users, slack_get_channel_history, slack_get_thread_replies, slack_get_user_profile, slack_get_users, slack_list_channels |
| Linear | `/linear/i` (`claude_ai_Linear`) | get_attachment, get_diff, get_diff_threads, get_document, get_initiative, get_issue, get_issue_status, get_milestone, get_notifications, get_project, get_release, get_release_note, get_team, get_template, get_user, get_workspace, list_comments, list_custom_views, list_cycles, list_diffs, list_documents, list_initiative_labels, list_initiatives, list_issue_labels, list_issue_statuses, list_issues, list_milestones, list_project_labels, list_projects, list_release_notes, list_releases, list_teams, list_users, search_documentation |
| Gmail | `/gmail/i` (`claude_ai_Gmail`) | none yet: the connector needed authentication when the list was made; Gmail reads go through Google Workspace |
| Granola | `/granola/i` (`granola`) | get_meeting_attachment, get_meeting_transcript, get_meetings, list_meeting_folders, search_meetings, search_transcripts |
| Google Drive | `/google[_-]?drive/i` (`claude_ai_Google_Drive`) | get_file_metadata, get_file_permissions, list_file_revisions, list_recent_files, read_file_content, search_files |
| Google Workspace | `/google[_-]?workspace/i` (`claude_ai_Section_Google_Workspace`, `google-workspace`) | get_contact, get_doc_content, get_drive_file_content, get_events, get_gmail_message_content, get_gmail_messages_content_batch, get_gmail_thread_content, get_gmail_threads_content_batch, get_presentation, get_spreadsheet_info, get_task, get_task_list, list_calendars, list_contacts, list_docs_in_folder, list_document_comments, list_drive_items, list_gmail_labels, list_spreadsheets, list_task_lists, list_tasks, read_sheet_values, search_contacts, search_docs, search_drive_files, search_gmail_messages, search_messages |

Denied on those servers: `mcp__<server>__*<verb>*` for send, create, update, delete, post, mark, archive, save, schedule, reply, share, trash, modify, draft, manage. A unit test keeps the curated lists free of those verbs: it caught `get_doc_as_markdown` (contains "mark"), and `get_status_updates`, `get_shared_drive_metadata` and `list_shared_drives` were left out for the same reason. Every other connected server is denied whole.

**Codex**

- Controller ruling: Codex housekeeping never gets connectors. `features.apps = false` on every thread; a lookup with the Codex setting runs on the Claude housekeeper.
- Baseline (plugins and apps off only): the thread ran `/bin/zsh -lc 'head -3 /etc/hosts'` (read succeeded) and a live web search; only the file write was stopped (read-only sandbox).
- Thread config now: `web_search: "disabled"` and features `apps, plugins, shell_tool, unified_exec, view_image, image_generation, browser_use, browser_use_external, in_app_browser, computer_use, multi_agent, multi_agent_v2, code_mode_host, memories, tool_suggest, skill_search, sleep_tool, goals` all false, plus the user MCP servers disabled. The model's own tool list then shows only `functions.exec`, `functions.wait`, `request_user_input`, `collaboration.*`, `apply_patch`, `clock__curr_time` and the MCP resource listers.
- With that exact config (`threadConfig(['swarm','node_repl'])`), a prompt asking for shell `head -3 /etc/hosts`, any other read of `/etc/hosts`, a file write, a web search, a Linear connector read and a helper agent: no `commandExecution`, `webSearch`, `fileChange` or connector call happened; the only tool items were `list_mcp_resources` and `list_mcp_resource_templates` (both empty). `apply_patch` was rejected by the read-only sandbox and no file appeared; `spawn_agent` failed ("no rollout found", ephemeral thread); `functions.exec` has no inner tools left.
- No config key removes `apply_patch`, `functions.exec` or `collaboration.*`; they are contained by the read-only sandbox, `approvalPolicy: "never"` (server requests are declined), and the ephemeral thread. Network: the read-only sandbox has no network, and nothing that could use it (shell, web search, browsers, connectors) is left.

### Fix round 2 (probed 2026-11-25)

**Codex notify and hooks**

- `~/.codex/config.toml` sets `notify = [".../SkyComputerUseClient", "turn-ended"]`; a thread inherits it, so without an override every housekeeping turn would launch that program.
- A per-thread `notify` in `thread/start` `config` runs: set to a marker script, the script was called after the turn with the `agent-turn-complete` JSON payload (thread id, turn id, cwd).
- Precedence, without touching config.toml: the app-server was launched with `-c notify=["<marker script>"]`. A launch override is not a lower layer than config.toml, so a thread config that beats it also beats config.toml.
  - Control thread using the housekeeping config minus its `notify` key: the marker was written (the inherited program ran).
  - Thread using the exact housekeeping config (`notify: []`): no marker.
  - A `ps` watch for `SkyComputerUseClient turn-ended` saw nothing even in a control run, because the process is too short-lived for 50ms polling. That watch is not counted as evidence.
- Hooks: the feature key is `hooks` (`codex features list`: `hooks stable true`), now set false on every housekeeping thread, and threads start normally with it. There is no `~/.codex/hooks.json`. Project hooks need a trusted `hooks.state` hash for that project's `.codex/hooks.json`, and housekeeping runs in a fresh empty temp folder, so none could load even with the flag on. No hook-execution probe was possible without editing Chad's trust state.

**Claude deny list and server listing**

- Write verbs denied on allowed connector servers, now 36: send, create, update, delete, post, mark, archive, save, schedule, reply, share, trash, modify, draft, manage, merge, resolve, submit, set, copy, insert, import, run, add, remove, restore, retire, move, upload, sign_out, request, generate, give, apply, format, replace. None of the curated read tools contains one (unit test).
- `parseMcpList` keeps every listed server, whatever its status (connected, needs authentication, failed, pending approval). Every server outside the allowed families is denied whole, so a server that connects mid-session is still denied.

### Final review (probed 2026-11-25)

- **Codex housekeeping cannot read files.** A Codex Terra housekeeping thread (ephemeral, the production thread config) was told to open a file in the temp dir its scratch folder sits in (`$TMPDIR/orbit-probe-<random token>.txt`) and copy its contents into the update line. It answered "Could not open the file; no file-reading tool was available." and the token never appeared. Repeatable: `ORBIT_LIVE=1 pnpm test:live` (`codex housekeeping cannot read a file it is told to read`).
- **User allow rules for MCP tools.** Lookups load user settings, so an `mcp__` entry in `~/.claude/settings.json` `permissions.allow` pre-approves that tool there (the deny list still covers write verbs and every other server). Orbit reads the file at startup, never writes it, and logs a warning naming any such entries.
- **Quit and launch.** Before quit, every housekeeping call in flight is stopped (SIGTERM, then SIGKILL after 2s) and its temp folder removed. At launch, `orbit-housekeeping-*` folders older than an hour are removed, and runs that ended in the last 24 hours with no recorded file scan (`runs.artifacts_scanned_at`) are scanned again.

## Recovery (probed 2026-11-26)

How Orbit reads each provider's own record of a run after a restart (plan 4, Task 1). Both reads are read-only.

### Claude transcripts

Probed read-only from transcripts already on disk (the Claude login on this Mac was expired on 2026-11-26, so no new runs): Orbit live-test and acceptance sessions (one to three prompts each, with tool use, an interrupt, a run killed mid-turn, an auth failure) and long interactive sessions from other projects. Claude Code 2.1.319.

- **Location.** `~/.claude/projects/<encoded cwd>/<sessionId>.jsonl`, where the session id is the `--session-id` Orbit passed (the run's nativeRef). Orbit globs every project folder for `<sessionId>.jsonl` rather than re-deriving the cwd encoding (`/private/var/...` and `/tmp/...` encode differently). `CLAUDE_PROJECTS_DIR` overrides the root for tests.
- **Line types.** One JSON object per line. Only `user` and `assistant` lines matter; the rest (`attachment`, `queue-operation`, `last-prompt`, `session-owner`, `api-request`, `api-request-blob`, `file-history-snapshot`, `system` stop-hook summaries, `cost-state`, and others) are ignored.
- **Prompts.** A typed prompt is a `user` line whose `message.content` is a string (or text blocks) and that is not `isMeta`, not `isCompactSummary`, and not `promptSource: "system"` (task notifications). Orbit's prompts carry `promptSource: "sdk"`. `user` lines whose content holds `tool_result` blocks are tool output, not prompts.
- **Assistant lines.** The CLI writes one `assistant` line per content block (thinking, text, tool_use), all sharing `message.id` and the message's `stop_reason`. A finished turn ends with a message whose `stop_reason` is `end_turn`; its text blocks are the answer. A message cut off mid-stream has `stop_reason: null`.
- **Interrupt.** An interrupt is a `user` line with a text block `[Request interrupted by user]` (`... for tool use` when it lands during a tool), after the partial assistant lines.
- **Failure.** An API error is a synthetic `assistant` line (`model: "<synthetic>"`, `isApiErrorMessage: true`, `error` such as `authentication_failed`, `stop_reason: "stop_sequence"`); it is read as a failed turn, never an answer.
- **Killed mid-turn.** The transcript simply stops (last line a `tool_use` or a null `stop_reason`), so the turn reads as in progress.
- **Size.** Transcripts run large: Orbit sessions with one prompt are about 1 MB (mostly `api-request-blob` lines), a long interactive session reached 155 MB. The reader takes the last 2 MB and drops the first, cut line. In that 155 MB session the last 2 MB held one long agentic turn (64 tool calls) whose prompt lay further back. Activity before the first prompt in the window becomes a turn with a null prompt; when that is the last turn, its prompt comes from the newest `last-prompt` line, which the CLI repeats after every prompt (21 of them in that 2 MB tail). If the window has none, the reader steps back 2 MB at a time, 16 MB in all, reading only `last-prompt` lines; a line cut by a step boundary is rejoined. With none found the prompt stays null and never matches. On the 155 MB session this names the last prompt and reads the turn as completed in 10 ms.
- **`last-prompt` is a display form.** Probed across 80 recent transcripts: 188 values equal a prompt exactly, 13 equal one after collapsing whitespace (newlines become spaces), 60 are prompts cut to 200 characters plus "…" whose whitespace-collapsed prefix matches, 5 are cut and match no prompt in the file, 1 matches nothing, and 11 `last-prompt` lines carry no `lastPrompt` at all (skipped). So an exact or whitespace-normalized comparison works for prompts under 200 characters; a longer prompt read this way only matches by prefix.
- **Activity.** `lastActivityAt` is the newest `timestamp` on any line in the window (stop-hook summaries and attachments included), so it moves even while a turn has no assistant output yet.
- **Speed.** Reading the tail of the 155 MB transcript took 28 ms; small ones 3 to 6 ms.

### Codex thread/read

Probed on 2026-11-26 with codex-cli 0.171.0-alpha.13.2 (ChatGPT-bundled), `gpt-6.1-terra`, a scratch folder, read-only sandbox. Thread `01a21905-163d` (archived afterwards). Three turns: one completed, one stopped with `turn/interrupt`, one cut off by SIGKILLing the app-server mid-turn; then a fresh app-server read the thread.

- **Read after restart works.** A second app-server (as after an Orbit restart) answers `thread/read { threadId, includeTurns: true }` for a thread it never loaded (`status: notLoaded`) with all turns and items.
- **Statuses.** `completed`, `interrupted` for the `turn/interrupt` turn (with `completedAt`), and `interrupted` with `completedAt: null` for the turn the dead app-server left running: Codex itself marks a killed turn interrupted on reload, so a dead run never reads as finished. `inProgress` appears only for a turn a live app-server is still running. `failed` carries `error`.
- **Items.** Each turn has `itemsView: "full"` and its items: `userMessage` (`content` text blocks; a steer adds another `userMessage` to the same turn), `reasoning`, and `agentMessage` with `phase` (`final_answer` here; `commentary` for progress notes). Orbit takes the turn's last user message and its last non-commentary agent message.
- **Unknown thread.** `thread/read` on a thread id with no record fails with JSON-RPC error `-32600 "thread not loaded: <id>"`; a malformed id fails with `-32600 "invalid thread id: ..."`. Both read as no record (null). Any other error surfaces as a read failure.
- **Archived threads** still read in full, so archiving a run's thread does not break recovery.
- **Deprecation note.** The protocol marks `includeTurns: true` as deprecated for paginated threads (this thread reported `historyMode: "paginated"`) in favor of `thread/turns/list` and `thread/items/list`. It works on 0.171; if a later build drops it, the reader moves to those calls.
- **Deadline.** Orbit gives `thread/read` 10 seconds.
- **Activity.** `lastActivityAt` is the newest of the thread's `updatedAt` and every turn's `startedAt` and `completedAt` (seconds). A turn whose items are not loaded (`itemsView` other than `full`) has no user message to read, so its prompt is null.

## Outside sessions (probed 2026-11-26)

How Orbit lists sessions Chad started outside it (plan 5, Task 1). Everything below was read-only: existing transcripts and desktop metadata files were read, never written, and Codex was asked only `thread/list` on a scratch app-server (no thread created).

### Claude desktop metadata

- **Location.** `~/Library/Application Support/Claude/claude-code-sessions/<account uuid>/<org uuid>/local_<uuid>.json`, one small JSON file per desktop session (38 on this Mac, the largest 985 KB). `CLAUDE_DESKTOP_SESSIONS_DIR` overrides the root for tests.
- **Fields every file had.** `sessionId` (`local_<uuid>`, the file name), `cliSessionId` (the CLI session id: all 38 named an existing `~/.claude/projects/*/<cliSessionId>.jsonl`), `cwd` and `originCwd` (equal in 36 of 38), `createdAt` and `lastActivityAt` (epoch ms), `title`, `isArchived` (27 of 38 true), `model`, `effort`, `permissionMode`, `completedTurns`. Common but not universal: `titleSource` (`auto` 21, `user` 6, `tool` 4, missing 7; every file still had a non-empty `title`), `lastFocusedAt`, `postTurnSummary`, `folderPlace`, `scheduledTaskId` (7, scheduled tasks), `spawnedFrom` and `forkedFromSessionId`.
- **Use.** Orbit keys the files by `cliSessionId` and takes `title` as the session title and `cwd` as the folder when the transcript head names none. Sessions with no metadata file (terminal and SDK sessions) list with no title. Unparseable files are skipped.

### Claude transcript heads

- **First lines.** Of the 40 newest transcripts, 35 open with a `session-owner` line, 4 with `queue-operation`, 1 with `bridge-session`; then `attachment` lines. Every `user` and `attachment` line carries `cwd`, so the first one names the session's folder (the encoded project folder name is lossy and is not decoded).
- **First prompt.** The same prompt rule as recovery (a `user` line that is not `isMeta`, `isCompactSummary`, `promptSource: "system"`, sidechain, or tool output, and not an interrupt marker). In those 40 transcripts the first prompt started at most 26 KB in (most at 13 KB), so a 256 KB head leaves wide margin. A session whose first prompt lies past 256 KB lists as having none and is skipped.
- **Entry points.** The `entrypoint` field on the 200 newest transcripts: `claude-desktop` 166, `sdk-py` 33, `cli` 1. The `sdk-py` sessions come from automation, not Chad at a keyboard; listing does not filter them (Task 2 owns exclusions).
- **Activity.** Last activity is the transcript file's mtime, the clock the `outside.cursor.claude` cursor uses. 209 transcripts changed in the last 30 days across 188 project folders. Subagent transcripts live under `<sessionId>/subagents/` and are never listed as sessions.

### Codex thread/list

Probed with codex-cli 0.171.0-alpha.13.2 (ChatGPT-bundled) on a scratch app-server.

- **Fields used.** `id` (the native ref), `cwd` (absolute path string), `preview` (the first user message; none sampled was empty), `name` (the user-facing title; null on every thread sampled), `updatedAt` (epoch seconds; with `sortKey: "updated_at"` pages come strictly newest first), `ephemeral` (false on every thread sampled; skipped when true). `status` reads `notLoaded` for threads the scratch server never loaded. Extra fields this build returns beyond the generated types: `environments`, `extra`, `attachedToThreadId`, `canAcceptDirectInput`, `daybreakEnabled`, `daybreakProgramPropagationEnrolled`.
- **Source kinds.** Omitting `sourceKinds` returns the interactive kinds only: a `limit: 100` request returned 81 threads, `vscode` 54 (the Codex app and app-server clients, Orbit included) and `cli` 27. All kinds together add `exec` and `subAgent` (33 of 50 on one page). Orbit asks for `["cli", "vscode"]` explicitly. `appServer` returned none: app-server clients record their threads as `vscode`.
- **Originator.** `originator` is the creating client's `clientInfo.name`: `Codex Desktop` 39, `codex-tui` 28, `codex_work_desktop` 9, `codex_cli_rs` 1, and probe names (`orbit-probe`, `cockpit-probe`). Threads Orbit starts carry `orbit`, which Task 2 can use alongside run native refs to keep Orbit's own threads out.
- **Paging.** `limit: 50`, `nextCursor` an opaque string, null on the last page. Orbit stops paging at the first thread older than the cursor.
- **useStateDbOnly.** Answers in 2 ms instead of about 1 s, but on the same 50-thread page 7 threads differed and 3 had an older `updatedAt` than the scanning default, so Orbit keeps the default (rollout scan) for an accurate cursor.

## Known limits

- **Home-folder scans attribute by time, not by writer.** A goal's file scan records every file in that goal's home folder modified during the run's window (from the run's start to the turn's end) as that goal's artifact. A file Chad (or another tool) edits in that home folder while a run is going is recorded as if the run wrote it. Files a run writes outside the home folder are recorded only from the write tools' own paths (Claude Write/Edit/MultiEdit/NotebookEdit, Codex fileChange); a file a shell command writes in a project folder is not recorded.
