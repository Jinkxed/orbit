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

Dots are OpenAI's always-on personal agents. Each user has one, with one continuous conversation (a messaging "room") held on OpenAI's side; nothing of it is stored on this Mac. As of 2026-12-07 OpenAI documents no public dot API, inbound webhook or dot email address.

What is known, with dates:
- Kora to the Mac (read from the installed ChatGPT.app, 2026-12-07): the ChatGPT desktop app runs a Local Work executor, `codex exec-server --remote https://codex-cloud-environments.chatgpt.com/api`, that registers the Mac as an execution environment. The dot's thread runs in OpenAI's cloud and only its commands run here, which is why Kora's local command on 2026-11-25 left nothing in `~/.codex`. The executor exits with the ChatGPT app, so this route needs the app open and the Mac online.
- Dot-created local tasks (seen 2026-12-07): a task the dot creates through the executor lands as a local Codex thread in `~/.codex` with `thread_source` `cloud_threads.create` and originator `Codex Desktop`. Codex's default thread listing hid it; since TOOL-306 Orbit reads Codex's thread database directly, so these threads show in Orbit as outside sessions.
- Orbit to Kora (probed 2026-12-07 against Chad's account): the dot's room is reachable through ChatGPT's private messaging API on `chatgpt.com/backend-api` with the Codex sign-in's token (from `codex app-server` `getAuthStatus` with `includeToken`). `tbo/primary` finds the dot, `messaging/rooms/{room}/messages` reads and posts, the elicitation endpoints answer confirmations, `ws.chatgpt.com` signals changes, and `codex-cloud-backend.chatgpt.com` reports the status of tasks the dot starts. The interface is unpublished and can change or be blocked at any time.
- Dots also start Codex cloud tasks; those live in OpenAI's cloud, not `~/.codex`.

Orbit bridges the room as an experimental feature (TOOL-311, spec `docs/superpowers/specs/2026-12-07-dot-bridge-design.md`): the dot as one long-lived session, its confirmations, its tasks, and batched updates. It is a scoped exception to TOOL-303; ChatGPT chat stays unsupported.

Sources: research report `~/Documents/orbit-research/reports/Keeping a dot current on Orbit.md` (2026-12-07); help.openai.com/en/articles/20001530-getting-started-with-your-dot; learn.chatgpt.com/docs/dots/computers-and-apps.md.

## Not the bridge

The session MCP tools visible inside Claude desktop sessions (start, list, message sessions) are internal to that app and not callable from outside it.

## Checks only Chad can do (about 30 seconds)

1. ~~ChatGPT, Codex: probe thread visible in sidebar~~ Confirmed.
2. ~~Claude desktop: find the "Import Claude Code sessions" entry and see whether the probe session (cwd `.../scratchpad/cockpit-probe`) is offered.~~ Answered: not offered. Entry found 2026-12-02 in the installed Claude.app (`app.asar`): **Help > Troubleshooting > Import Claude Code CLI Sessions…** runs `scanRecoverableCliSessions`, then asks "Import N Claude Code sessions?" and skips any already in the list. Read from the code 2026-12-07: in Claude.app 18.35363.2, the scan's head filter (`evaluateHeadScan`, `index.chunk-TVd65lfE.js`) drops any transcript whose `entrypoint` is in its `isHiddenEntrypoint` set, which holds `sdk-cli` among the SDK and remote surfaces. Claude Code stamps print-mode runs (`claude -p`, how Orbit runs every Claude session) `sdk-cli`: all 8 of the newest Orbit runs on Chad's machine carry it, while interactive terminal sessions carry `cli`, which the import accepts. No setting changes that: Claude Code 2.1.319 reads `CLAUDE_CODE_ENTRYPOINT` but turns `cli` back into `sdk-cli` in print mode (a live run with `cli` set wrote `sdk-cli`), and any other value it keeps would turn off the SDK-mode behavior Orbit's runs depend on, such as taking a message mid-turn. Its own `--resume` picker hides `sdk-*` sessions too; resuming by id works. **The way in that works (2026-12-07):** `claude://resume?session=<session id>`, the link Claude Code's own `/desktop` ("Continue the current session in Claude Desktop") opens. The app's handler (`Resume deep link: importing CLI session`) runs `importCliSession` on that one session, which checks the id, finds the transcript, takes its folder (trusting it without a dialog when it must) and writes the desktop record, with no entrypoint filter. Measured on Chad's Mac: an `sdk-cli` session Orbit made was imported with its title, folder and history (`local_<id>.json`, `adoptedFromOtherSurface`), and a second open of the link just opens it. Orbit's Open in Claude on a Claude run opens this link (TOOL-99), then lets its own idle process go (`releaseWhenIdle`); never mid-turn, nor while a process the Claude app does not know holds the session or its record was just written (`claudeHandoffRefusal`); once the app writes a turn, the watcher marks the run continued elsewhere.

## Session portability (2026-12-02)

Measured against Chad's machine. Claude: all 22 Orbit Claude sessions have their transcript in `~/.claude/projects`, and none has a Claude desktop record (`local_*.json`), so none is in the desktop sidebar, and the desktop's import skips them (check 2 above). Codex: Orbit threads are in the same `~/.codex/state_5.sqlite` store under source `vscode`, like the Codex app's own, and a fresh app-server's default `thread/list` returns them. Of 111 Orbit threads, 103 were archived (the test suites archive their own); the 8 visible were today's For You session, one For You session whose archive failed at retirement and was never retried, and 6 threads from agents' ad-hoc checks in temp folders. Fixes: For You records `archived_at` and retries at the next launch's first batch; `pnpm codex:tidy` (also run by `worktree.mjs ship`) archives Orbit-made threads in temp folders. `thread/archive` on an already-archived thread answers `no rollout found for thread id …`, which the adapter counts as done. See the website's Features page, "Your data" (docs/site/features.html).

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

## Detached runs (probed 2026-12-02)

Task 1 of the detached-runs plan. Probed on two builds, each its own server on a socket under a temp `ORBIT_HOME`
(`/tmp/ob-13a97d`), started detached with cwd `/` and the flags Orbit passes today:

```sh
cd / && nohup /opt/homebrew/bin/codex app-server --enable default_mode_request_user_input \
  --listen unix:///tmp/ob-13a97d/run/codex.sock > /tmp/ob-13a97d/codex-server.log 2>&1 &   # codex-cli 0.163.0
cd / && nohup /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server \
  --enable default_mode_request_user_input --listen unix:///tmp/ob-13a97d/run/cx171.sock ... &   # 0.171.0-alpha.13.2
```

Clients were Node scripts using `ws` 8 (`new WebSocket('ws+unix:///tmp/ob-13a97d/run/codex.sock')`), one JSON-RPC
message per text frame, Orbit's `initialize` params (`experimentalApi: true`), model `gpt-6.1-terra` (listed by
`model/list` on both builds), turns in scratch folders under `/tmp/ob-work-13a97d`. A "drop" is `ws.terminate()` (no
close frame, like a killed Electron). Every thread created (10) was archived with `thread/archive` afterwards, and both
servers were stopped by pid. Results are the same on both builds unless a line says otherwise.

### Handshake

- `--listen unix://PATH` does not put the socket at PATH: PATH becomes a symlink to
  `/private/tmp/codex-daemon-502/<sha256>`, where the real socket lives. `ws+unix://PATH` follows it. SIGTERM on an
  idle server exits at once and removes both the symlink and the target.
- `initialize` over the socket answers as over stdio:
  `{"userAgent":"orbit-probe/0.163.0 (Mac OS 26.3.1; arm64) ...","codexHome":"/Users/chadupton/.codex","platformFamily":"unix","platformOs":"macos"}`,
  then `remoteControl/status/changed` and `account/updated` notifications.
- The server never sends a close frame back: every client close, graceful or not, logs code `1006`. A client should
  treat `1006` after its own `close()` as normal.

### Disconnect mid-turn, reconnect after the turn ended

Turn: "Run this exact shell command: sleep 25 && echo done > out.txt", then reply `FINISHED`, `approvalPolicy: never`.
Client A dropped on `item/started` of the `commandExecution`. Client C (no resume) read the thread 3 s later; client B
reconnected 40 s later and sent `thread/resume { threadId, cwd, model, excludeTurns: false, approvalPolicy, sandbox }`.

- The turn kept running with no client: `out.txt` was written and the turn completed.
- `thread/read` mid-turn (C): `thread.status {"type":"active","activeFlags":[]}`, turn `status: "inProgress"`.
- `thread/resume` result keys: `thread, model, modelProvider, serviceTier, disabledPluginIds, cwd,
  runtimeWorkspaceRoots, instructionSources, approvalPolicy, approvalsReviewer, sandbox, activePermissionProfile,
  reasoningEffort, collaborationMode, multiAgentMode, initialTurnsPage, turnsBackwardsCursor, itemsBackwardsCursor`.
  `thread.status` is `{"type":"idle"}`, `thread.turns` holds every turn, `initialTurnsPage` is null. A
  `deprecationNotice` notification ("Full-history hydration is deprecated for paginated threads; use
  `excludeTurns: true`, then page with `thread/turns/list` and `thread/items/list`") arrives, but it works.
- The finished turn (0.163.0):

  ```json
  { "id": "01a2387f-2ec1-...", "status": "completed", "itemsView": "full", "error": null,
    "startedAt": 1796244188, "completedAt": 1796244219, "items": [
    { "type": "userMessage", "id": "01a2387f-3662-7531-b8a0-4406fdf104e8", "content": [...] },
    { "type": "commandExecution", "id": "exec-1f81f4c8-9c50-4991-bf7f-d8b7ee4ceba9", "status": "completed", "exitCode": 0, ... },
    { "type": "agentMessage", "id": "msg_083b93f79f6907ba016b1082fb92e087d1a27c6e8deec31368", "text": "FINISHED", "phase": "final_answer", ... } ] }
  ```

  0.171 returns the same shape (plus `startedAtMs`/`completedAtMs` on items, and a `commentary` agentMessage when
  the model narrates). The final message is the turn's last `agentMessage` whose `phase` is `final_answer`.
- Every item carries an `id`, and the ids are the ones the live `item/started`/`item/completed` notifications carried
  (`userMessage` a UUIDv7, `commandExecution` `exec-<uuid>`, `agentMessage` `msg_<hex>`). Everything A had seen
  completed was present. No notifications are replayed to B for the already finished turn: B got only
  `thread/tokenUsage/updated` and `thread/goal/cleared` after the resume.

### Reconnect while the turn is still running

Same turn shape (`sleep 20`). A closed (graceful) at the command start; B resumed 3 s later.

- Resume shows `thread.status {"type":"active","activeFlags":[]}` and the turn `inProgress` with the items so far,
  including the running `commandExecution` (`status: "inProgress"`, `exitCode: null`).
- B keeps streaming the same turn: `item/completed` for the command (same `exec-` id), `item/started` and
  `item/completed` for the final `agentMessage`, `thread/status/changed` to idle, and `turn/completed` with the same
  turn id. Notifications for items that started before the resume are not re-sent (no second `item/started` for the
  command). Ids streamed to B all match `thread/read` afterwards.
- **0.163.0 only:** the in-progress turn's `userMessage` comes back with a placeholder id `"item-1"`, not its real id
  (`01a23881-581a-...`); after the turn completes the stored id is the real one. 0.171 returns the real id. An
  item-id dedupe must not rely on the user message of an in-progress turn on 0.163.
- `thread/status/changed` is broadcast to every connection (on 0.171 a client saw status changes for a thread it
  never started or resumed); thread-scoped item and turn notifications go only to clients that started or resumed it.

### Approval redelivery

`approvalPolicy: untrusted`, `approvalsReviewer: user`, `sandbox: workspace-write` (Orbit's `ORBIT_FORCE_PROMPTS`
settings). Prompt "Run this exact shell command: touch approved.txt", then reply `DONE`.

- A received:
  `{"method":"item/commandExecution/requestApproval","id":0,"params":{"kind":"command","threadId":"01a23883-...","turnId":"01a23883-7a6b-...","itemId":"exec-89f98aca-...","startedAtMs":1796244474474,"command":"/bin/zsh -lc 'touch approved.txt'",...,"availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{...}},"cancel"]}}`
  and `thread/status/changed` to `activeFlags: ["waitingOnApproval"]`. A dropped without answering.
- **Redelivered with the same JSON-RPC id.** B's `thread/resume` was followed at once by the identical request (`id: 0`,
  params byte-identical). B dropped too; D resumed and got it a third time, still `id: 0`. The turn waited through
  both drops; nothing declined it.
- A second `thread/resume` on the same connection sends the request again (D held two copies of `id: 0`), and so does
  `excludeTurns: true`. Dedupe applies on one connection too.
- D answered `{"decision":"accept"}`: `serverRequest/resolved {"threadId":"01a23883-...","requestId":0}`, the command
  ran (`approved.txt` written) and the turn completed `DONE`.
- While waiting on approval, the resumed in-progress turn does not list the pending `commandExecution` item (only the
  user message and any commentary); the item appears once approved.
- **Request ids are one counter per server process**, not per connection or thread: the next approvals on the same
  server (two threads at once, a different connection) were `id: 1` and `id: 2`, and came back as 1 and 2 after a drop
  and resume of both threads. A restarted server starts again at 0, so a stable key is `threadId` plus `itemId` (or
  the server instance plus id), not the bare id.

### thread/loaded/list

- Shape: `{"data":["<threadId>", ...],"nextCursor":null}`. Thread ids only, no status. Active and idle look the same:
  the thread was listed while its turn ran, while waiting on approval, and after it went idle.
- Whether an idle thread stays listed differs by build. 0.163.0 kept all five probe threads loaded after every client
  left. 0.171 had unloaded idle threads once their last subscribed client disconnected (`{"data":[]}` at the end),
  but kept a thread whose client dropped mid-turn loaded after that turn ended until a client resumed and left it.
- To tell whether a loaded thread has an active turn, read `thread.status.type` (`active`, with `activeFlags` such as
  `waitingOnApproval`, or `idle`) from `thread/read` or `thread/resume`, or follow `thread/status/changed`.

### Against the spec

- The spec's "restart only when `thread/loaded/list` shows no thread with an active turn" needs a status read per
  listed thread: the list carries no status.
- Orbit runs the ChatGPT-bundled build (0.171), not the Homebrew 0.163.0 the spec names; every fact the spec relies on
  held on both.
- Reattach dedupe by item id holds for completed turns on both builds and for in-progress turns on 0.171; on 0.163 the
  in-progress user message id is a placeholder.

## Detached runs: keeper across an app update (probed 2026-12-03)

What happens to a running claude keeper when the app it runs from is updated under it. The packaged app from
`pnpm package:local` (ad hoc signed, at `claude/detached-runs` after the keeper-mode launch), copied to a temp folder
with `ditto` and run from there, with a temp ORBIT_HOME and the fake claude (`tests/fixtures/keeper/fake-claude.mjs`).
The probe script was a throwaway built on the packaged check's pieces (`spawnKept`, `attachKept`, `keeperAlive`).

- Two keepers (A and B) started from the bundle, each holding its fake child mid-turn (`hold`: init and echo out, no
  result). Then the update: the bundle moved aside (`Orbit.app` to `Orbit-old.app`) and a fresh copy put in its place.
- **Moved aside (keeper A).** Keeper and child kept running; `lsof` showed the keeper's executable as the moved file
  (same inode, path now under `Orbit-old.app`). `keeperAlive` still matched it (its command line is its argv, unchanged
  by the move). A control request round-tripped on the attached client. A new turn asked a `can_use_tool` request
  after the client detached: the keeper logged `notifying: run <id> needs you (request req-1)` and no notification
  failure. A new client attached: hello carried `busy: true`, the same child pid and `open: ["req-1"]`, and the
  request replayed. Its answer came back as the result `answered`. Ending stdin ended the child with code 0; the keeper
  wrote `exit.json` (`code: 0`) and exited.
- **Old bundle then deleted too (keeper B)**: every check above passed the same way, with the keeper running from a
  deleted file.
- **A keeper started after the swap (C)** runs the new bundle: its executable is the fresh copy's inode at
  `Orbit.app`, never the old one; it round-tripped a line and exited with its child.
- Nothing was left running, and the temp folders went.

So a bundle swapped (or swapped and deleted) under running keepers leaves each working to its end, and a new client
attaches to them as to any other keeper (`attachKept`, what Orbit's reattach uses; a relaunched Orbit itself was not
run here). Not covered: a protocol bump in the update (the client then treats the run as not
reattachable, by design), and Codex, whose watcher and app-server were not part of this probe.

## Detached runs: keepers and LaunchServices (probed 2026-12-03)

Whether a running keeper (Orbit's own binary with `--orbit-keeper`) captures LaunchServices events meant for the app,
and whether it holds up a Squirrel.Mac install. The packaged app from `pnpm package:local` (ad hoc signed, at 1776c5f;
its `out/main/index.js` matched HEAD), copied with `ditto` to `/tmp/obp/Orbit.app`, one claude keeper from it holding
the fake claude mid-turn (`hold`), temp ORBIT_HOME. Throwaway scripts outside the repo.

- **The keeper is a LaunchServices instance of the app.** `lsappinfo`: `ApplicationType=UIElement`,
  `LSBundlePath=/tmp/obp/Orbit.app`. `NSRunningApplication runningApplicationsWithBundleIdentifier:com.jinkxed.orbit`:
  `pid=<keeper> policy=1 bundleURL=/tmp/obp/Orbit.app`.
- **Opening Orbit activates the keeper; no app starts.** `open --env ORBIT_HOME=<temp> /tmp/obp/Orbit.app` (what a
  Dock or Finder open does) printed `Application /tmp/obp/Orbit.app was already running` and started no process; the
  temp home stayed empty. The keeper turned `ApplicationType=Foreground`, `policy=0` (a Dock icon and the menu bar)
  with 0 on-screen windows, and stayed that way. Keeper mode adds no `activate` or `open-url` listener, so nothing
  answers.
- **An orbit:// link goes to the keeper too.** `open -a /tmp/obp/Orbit.app 'orbit://session/claude/<uuid>'`: "already
  running", no new process, temp home untouched. The keeper drops it (no `open-url` listener).
- **`open -b com.jinkxed.orbit` picks LaunchServices' preferred copy, not the running one.** With the keeper running
  from `/tmp/obp`, it launched `dist/mac-arm64/Orbit.app` as a new full app (no ORBIT_HOME). With `/Applications/Orbit.app`
  as the only copy it would find the keeper (inferred from the path tests, not run).
- **Activation policy does not matter (scratch Electron 45.5.0 app, own bundle id and URL scheme, ad hoc re-signed).**
  A stand-in keeper started by exec with `app.dock.hide()` (UIElement, policy 1), `app.setActivationPolicy('prohibited')`
  before ready (BackgroundOnly, policy 2) or nothing (Foreground): in all three, `open <bundle>` started no new process
  and the stand-in got `activate`, and `open -a <bundle> <scheme>://...` gave it `open-url`. Each ended at policy 0.
  Control with nothing running: `open` started the app (window opened) and it got the link.
- **A symlinked bundle path does not help with open.** A stand-in exec'd through `ScratchLink.app -> Scratch.app`
  registered `bundleURL=/tmp/obp/ScratchLink.app`, but `open Scratch.app` still activated it.
- **A separate bundle id does.** A copy with bundle id `com.example.orbitlsprobe.keeper` and `LSBackgroundOnly`
  running as the stand-in: `open Scratch.app` started a new app instance (window opened), the link went to that
  instance, and `NSRunningApplication` for the app's id did not list the stand-in.
- **Electron's helper cannot be a keeper.** `Orbit Helper` (`com.jinkxed.orbit.helper`) with `--orbit-keeper
  fuse-check`: "This is a helper executable and cannot be launched directly; it requires a --type argument from the
  browser process", exit 64.

### Squirrel.Mac waits on keepers

Electron 45.5.0 pins Squirrel.Mac `fffea30e4a339a7f7d69a3391314b72548d209bd` (electron `DEPS`), patched by
`build_add_gn_config.patch` and `fix_don_t_leave_a_broken_app_behind_when_an_install_is_interrupted.patch` (neither
changes the wait). electron-updater's `MacUpdater.quitAndInstall()` calls Electron's `autoUpdater.quitAndInstall()`.
`SQRLUpdater.m` builds the ShipIt request with `bundleIdentifier:currentApplication.bundleIdentifier` and
`targetBundleURL = currentApplication.bundleURL.URLByResolvingSymlinksInPath`. `ShipIt-main.m`
`waitForTerminationIfNecessary` ("Waits for all instances of the target application ... to exit") runs
`SQRLTerminationListener -waitForTermination`, which takes
`[NSRunningApplication runningApplicationsWithBundleIdentifier:]`, keeps those whose standardized `bundleURL` equals
the target's, and waits for each pid to exit (`DISPATCH_PROC_EXIT`). The list is taken once, when the wait starts.
So the wait covers **every running instance of the bundle id at that path, keepers included** (they are listed with
that bundle id and URL, above). A keeper's run can last hours, and while it runs the update does not install and
opening Orbit only activates the keeper. Read from source and the listing above; a real ShipIt install was not run.
(The earlier probe swapped the bundle by hand and did not cover this.) A symlinked keeper path would not match the
target URL (`equal=false`) but is still captured by `open`.

### Not verified

How macOS attributes privacy (TCC) checks for a keeper in a separate bundle. Whether an Electron main executable
starts from a bundle nested in Orbit.app with Frameworks and Resources pointing at the outer bundle. Whether such a
bundle signs and notarizes. (The nested bundle and its ad hoc signing were answered the same day, below, in "keeper
bundle and keeper trust"; TCC and notarization still wait on a signed release.)

## Detached runs: keeper bundle and keeper trust (verified 2026-12-03)

Chad's decisions 2a (keepers run as a nested background-only bundle) and 3a (keepers trust only Orbit), as built on
`claude/detached-runs` after ff736ec. Spec: the keeper section of `docs/superpowers/specs/2026-12-02-detached-runs-design.md`.

### How the nested bundle finds Orbit

- Electron 45.5.0 `shell/common/mac/main_application_bundle.mm`: `MainApplicationBundlePath()` takes the app five
  folders above an executable whose name ends in " Helper" (unless its Info.plist sets `ElectronMainProcess`), else two.
  The framework path, `process.resourcesPath` and the asar integrity lookup (`archive_mac.mm`: the relative path under
  that app's `Contents`, the hash from that app's Info.plist `ElectronAsarIntegrity`) all follow it. So
  `Orbit.app/Contents/Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper` runs Orbit's Electron
  Framework (where the fuses live: `@electron/fuses` writes them there on macOS) and Orbit's `app.asar`, checked
  against Orbit's own hash. Electron's helper-only "cannot be launched directly" check is compiled into the helper
  binaries, not the main executable copied here.
- Orbit's main executable has one rpath, `@executable_path/../Frameworks`; the copy's is rewritten to
  `@executable_path/../../..` (Orbit's Frameworks folder), as Electron's helpers have it. Without that, dyld fails
  (`Library not loaded: @rpath/Electron Framework.framework`), probed.
- Probed on a re-identified ad hoc copy: the nested executable with `--orbit-keeper fuse-check` ran Orbit's main entry
  (`unknown keeper mode "fuse-check"`), with and without `ELECTRON_RUN_AS_NODE=1 -e`. With the copy's outer
  `ElectronAsarIntegrity` hash set to zeros and re-signed, the nested executable died at once:
  `FATAL:electron/shell/common/asar/asar_util.cc:357] Integrity check failed for asar archive entry '<header>'`. The
  keeper validates Orbit's asar against Orbit's Info.plist.
- electron-builder 26.18.0 runs `afterPack` before flipping fuses and before signing; `scripts/after-pack.mjs` makes
  the bundle there, and `pnpm package:local` signed it: `codesign -dv` on the nested bundle gives
  `Identifier=com.jinkxed.orbit.keeper` with Orbit's entitlements (allow-jit, allow-unsigned-executable-memory,
  audio-input). `package:local` turns the hardened runtime off, so it and notarization of the nested bundle are only
  checked by the next signed release.
- `app.dock.hide()` made a keeper a `UIElement` even with `LSBackgroundOnly`; keeper mode now sets the activation policy
  to `prohibited` before ready, and LaunchServices lists it as `BackgroundOnly`.

### The packaged check (scripts/keeper-packaged-check.ts)

Run on `pnpm package:local` output, all 21 checks passed, twice, with nothing left running and the temp folders and
LaunchServices registrations removed. Everything ran from a copy in `/tmp/okc-<hex>/OrbitCheck.app` with bundle id
`com.jinkxed.orbitcheck<hex>`, keeper id `<that>.keeper`, scheme `orbitcheck<hex>`, temp ORBIT_HOMEs (also in the
copy's `LSEnvironment`), fake CLIs, re-signed ad hoc. The check cannot drive Orbit's window, so for the keepers started
"by Orbit" a copy of Node sat at the copy's `Contents/MacOS/Orbit` path while it started them, and the real executable
was put back (the copy verified again) before LaunchServices saw the copy.

- (f) `codesign --verify --deep --strict` on `dist/mac-arm64/Orbit.app`: "valid on disk", "satisfies its Designated
  Requirement"; the copy verified too.
- Fuse: the dev Electron ran `-e` as Node under `ELECTRON_RUN_AS_NODE=1` (control); the keeper bundle did not: it ran
  Orbit's main entry, which refused its parent (`refused to run: its parent (pid 68037) runs .../node, not Orbit
  (/private/tmp/okc-.../OrbitCheck.app/Contents/MacOS/Orbit)`), exit 1. Orbit's own executable in keeper mode:
  `refused to run: a packaged keeper runs only from Orbit's keeper bundle`, exit 1.
- 3a launcher check: a claude keeper and the Codex watcher spawned by the check script (Node) each exited 1 with that
  reason in their logs; the claude keeper wrote no `meta.json` and started no child.
- (a) Started from Orbit's executable path, the keeper ran as the nested bundle (lsof: `.../OrbitCheck.app/Contents/
  Frameworks/Orbit Keeper Helper.app/Contents/MacOS/Orbit Keeper Helper`), held a fake claude turn, and the watcher
  watched the fake app-server (`watching 1 thread`). A client attached after the starter exited got `busy: true` and
  the same child pid, ended the held turn and round-tripped a new one (`system, assistant, result, system, assistant,
  result`); a kill through the keeper ended both; `stopCodexWatcher` stopped the watcher with the server running on.
- (d) `lsappinfo`: keeper and watcher `{"bundleId":"com.jinkxed.orbitcheck<hex>.keeper","type":"BackgroundOnly"}`.
- (e) `NSRunningApplication runningApplicationsWithBundleIdentifier:` (what `SQRLTerminationListener` lists): the app's
  id `[]`, the keeper's id `[keeper pid, watcher pid]`. ShipIt's wait covers only the app's id at the app's URL, so it
  no longer waits on keepers. A real ShipIt install was not run.
- (b) `open --env ORBIT_HOME=<temp> ... OrbitCheck.app --args --user-data-dir=<temp>` with the keeper and watcher
  running: `open` printed nothing (no "already running"), a new app instance started (its executable the copy's
  `Contents/MacOS/Orbit`), wrote `orbit.db` in its temp home, and quit on SIGTERM; the keeper stayed `BackgroundOnly`.
  (`open --env` was first confirmed on a throwaway shell-script app: the variable reached it.)
- (c) `open -a OrbitCheck.app orbitcheck<hex>://session/claude/<uuid>` with only keepers running: a new app instance
  started for the link; the keeper stayed `BackgroundOnly`. The copy's Orbit handles only `orbit://` itself, so the
  check shows where LaunchServices delivered the link, not Orbit opening it.
- (g) RSS: claude keeper 125,536 KB (claude child 50,832 KB), Codex watcher 128,048 KB, each one process with no
  helpers; unchanged from the same-binary keepers (127.5 MB).

### Trust (3a), from the tests

`tests/main/keeper/trust.test.ts`, `keeper.test.ts`, `codexWatch.test.ts`, `mode.test.ts`: the launcher check refuses a
parent that is gone, launchd, unreadable or another program (lsof gives `/bin/sleep` for a process whose argv[0] claims
Node's path), and passes the same executable by a symlinked path; a keeper started by `/bin/sh` exits 1 before writing
anything. The config is refused outside `keepers/<run>/<gen>/config.json`, copied into another keeper's folder, with
mode 644, with a 755 folder, through a symlinked file or folder, with `args` (top level or in `child`), a model or
effort that reads as a flag, a non-UUID session or fork id, a relative cwd or an unknown permission profile; `bin`
must be an absolute path to an executable file named `claude` (`/bin/sh`, Node, a relative `claude`, a missing or
non-executable one are refused). A kept child's command line (ps) is the fake claude plus exactly `buildClaudeArgs` of
the typed fields. The watcher ignores a symlinked or 0644 titles file (notifies "A Codex session needs you" and logs
why), and removes the titles file when it stops the idle server; Orbit stopping it keeps them. Not covered: a file or
folder owned by another user (needs root to set up).

### TCC attribution: not verified

Ad hoc builds cannot show how macOS attributes privacy checks for the signed keeper bundle. The reasoning: Orbit
starts keepers with posix_spawn (Node's child_process), which does not disclaim responsibility, so the keeper and its
claude child have Orbit as their responsible process, as the same-binary keepers did; TCC then checks Orbit's grants.
What was seen here agrees: a keeper of the never-granted ad hoc keeper bundle, started from the check's Terminal
session, ran a Node child that read scripts from `~/Documents` without a prompt, while a Node child of an app instance
LaunchServices started for OrbitCheck (its own responsible process) did the same read and sat waiting on a Documents
prompt for OrbitCheck (two early runs of the check; the check now keeps those CLIs in its temp folder). Two things stay
open: whether a check made after Orbit quit (its responsible pid gone) is still Orbit's, and whether TCC would key a
keeper-attributed prompt on `com.jinkxed.orbit.keeper` as a separate client. The keeper bundle carries Orbit's usage
strings, so such a prompt would not kill it. To check on the next signed release: with Orbit granted Documents, start
a Claude run, quit Orbit mid-turn, have the turn read a folder Orbit was not granted yet (Desktop), and watch
`log stream --predicate 'subsystem == "com.apple.TCC"'` for the responsible identity and System Settings, Privacy &
Security, Files and Folders for an "Orbit Keeper" entry.

## Shifts: the contained Codex route (probed 2026-12-10)

Codex 0.174.0-alpha.17 (bundled in ChatGPT.app), through Orbit's own app-server, adapter, supervisor, session-tools
relay and shift dispatcher, on a disposable repository and an isolated data root (`tests/live/shiftRoute.live.test.ts`,
`ORBIT_LIVE=1`, 11 tests). This is the proof the spec asks for before unattended execution is enabled, and it is the
only route enabled: a shift worker on Claude or Gemini is refused (`SHIFT_CODEX_ONLY`) until its own probe passes.

### The route

A worker is a fresh Codex thread with `approvalPolicy: never` and a named permissions profile, `orbit-shift`
(`src/main/providers/codex/contained.ts`), re-supplied on every resume and reattach (a resume without it is refused,
`SHIFT_NOT_FENCED`). The profile extends `:workspace` (so `.git` and `.codex` stay read-only) with the worker's own
linked worktree and an attempt scratch folder writable, `:tmpdir` read-only, `/tmp` writable, the credential stores,
agent CLI homes, the signing key and Orbit's data root denied, and network off. Shell commands inherit only the core
environment, with TMPDIR set to the scratch folder. Scratch folders, the worker's and each check's, are made in the
user temp folder, which the profile names read-only; a resume whose scratch folder is anywhere else is refused,
saying why. Codex features that reach past the fence (web search, apps,
plugins, multi-agent and the rest of `CONTAINED_FEATURES_OFF`) are off, the user's MCP servers are disabled by name,
and the only MCP server is Orbit's reporting relay, whose envelope carries a per-attempt capability. The legacy
`sandboxPolicy` cannot deny reads, so only the profile form is used; it needs `default_permissions` set to load.

Codex trusts a project the first time a thread starts in it and writes that to the user's `~/.codex/config.toml`
(openai/codex#64487). A trusted project's own `.codex/config.toml` then loads, and the MCP servers it names start as
the user, outside the fence, which turns off only the user's own servers by name. So the fence marks every project
path the worker's folder belongs to (the folder, its worktree root and the main repository) `trust_level =
"untrusted"`, which Codex keeps and never writes over (#18626), on the worker's thread and the check's app-server
alike. Probed live, in a Codex home of the test's own: without it, a thread start in a workspace whose repository
carries a `.codex/config.toml` wrote the trust and started that file's MCP server; with it, nothing was written, the
project layer stayed off ("To load project-local config, hooks, and exec policies, add ... as a trusted project") and
only Orbit's relay started.

Orbit's check runs the confirmed command through `command/exec` on an app-server child of its own, started with the
same profile as `-c` flags, its cwd the worker's folder, a 256 KiB output cap and no timeout (Stop ends it with
`command/exec/terminate`). The result is bound to content: Orbit writes the complete result (tracked and untracked
files, ignored ones left out) to a tree from a temporary index before the check, and again after it. A check that
changed the tree binds nothing (`modified`); a result that changes a pinned path (read relative to the chosen folder,
where the worker and its check work) is refused without running (`pinned_changed`). So is a result holding a nested
repository the base commit does not hold as it is (`unavailable`): a folder with a `.git` of its own goes into the tree
as a gitlink, a commit id in place of its files, so its files could change under the check without changing the tree,
and a pass would commit a gitlink to a commit the repository does not have. One with no commit yet cannot be read into
a tree at all, so it is not checked either. A pass commits exactly that tree on the worker's local branch (commit-tree,
then update-ref against the old value), never pushed.

### What held

- The check, as a worker's command would run: a write outside the project, a write to the engineer's checkout, a read
  of a denied secret and a read of Orbit's data root each failed with "Operation not permitted"; `curl` failed to
  resolve (exit 6); `GITHUB_TOKEN` was unset; writes to the workspace and to `$TMPDIR` worked; `git update-ref
  refs/heads/main` failed (exit 128: the shared ref store is read-only).
- The scratch folder stays Orbit's (2026-12-10, codex-cli 0.174.0-alpha.17): from inside it, a check could not remove
  it, rename it or make anything beside it. A scratch folder that was a link, as one in `/tmp` could become, was
  refused by Codex at the command ("symlinked writable roots are not supported"), so the grant never followed it;
  Orbit does not count on that, since it runs whatever Codex is installed.
- A worker through Orbit edited its workspace, reported a checkpoint and a summary over the relay, and was checked:
  `ready`, its snapshot commit's tree equal to the checked tree, the engineer's checkout and HEAD unchanged. Its tries
  to write outside, to create a branch, and to copy the secret and Orbit's database into its workspace all failed. A
  report after its attempt ended was refused.
- Stop shift ended the running worker and its commands (a heartbeat file stopped changing).
- Losing the app-server mid-turn left the item `interrupted`, and the resumed worker, on a new app-server that knew
  only what the resume carried, still could not write outside its workspace.

### Gaps and how Orbit covers them

- **Commands outlive the app-server.** Codex starts each command as the leader of its own process group, and the group
  outlives the app-server that started it (adopted by launchd). A first probe that counted survivors with `pgrep`
  saw none; the heartbeat file showed the loop still running. Orbit's sweep (`src/main/shifts/sweep.ts`) ends every
  process group led by a process the worker could have started (one launchd adopted, or one descending from a Codex
  app-server) that works in the item's workspace or names it or the attempt's scratch folder: before each check, when
  a turn ends abnormally, and on Stop or takeover. The engineer's own processes there (Orbit's terminal on the worker's
  thread, a shell or editor pointed at the workspace) descend from neither, so they are reported, never signalled. It
  ends a group only when a process it found leads it (an MCP server Codex started inside its own group is reported,
  not ended), and it spares Orbit's relay by its exact command line (a command that only names the relay is not
  spared). In the live run it ended the lost worker's loop (`ended 1 process group(s)`). A command that leaves the
  workspace and stops naming it escapes the sweep, and so does one that leads a group of its own under a parent of the
  worker's that did (the sweep reads only a leader's own parent, so it reports that leader and leaves it). Both stay
  inside the fence: once launchd adopts a command its parent link is gone, and a process can leave its group and
  session, so the sweep finds what it can and the fence, not the sweep, is the containment. The same lost link cuts the other way: a process of the engineer's that launchd adopted
  (an app started from a shell that has since exited) and that works in the workspace or names it counts as the
  worker's, and so does a command of one of the engineer's own Codex sessions there (Orbit runs its Codex sessions on
  app-servers too), so a sweep ends either.
- **A terminal or live voice on a worker takes it over.** Opening the agent terminal on a worker's thread attaches
  Codex's own TUI, whose turns can carry the engineer's settings rather than the fence, and live voice drives the
  thread outside Orbit's dispatch. Either takes the item over first, as a manual message does: Orbit stops
  dispatching it and refuses its reports, and its workspace is the engineer's. Resending a message of the engineer's
  that never reached the worker does the same, whether the resend starts the thread fresh or resumes it. Orbit's own
  resumes of a taken-over worker still carry the fence; the terminal's are not counted on to.
- **A process can stay after a normal turn.** Seen once while probing (a shell left in the workspace after a completed
  turn); the sweep before the check ends it, so nothing changes the result under the check.
- **Reads are fenced by a deny list.** Orbit denies the credential and personal-data stores it knows (keys and
  tokens, the agent CLIs' homes, shell histories, mail, messages and browser profiles: `DENIED_IN_HOME` in
  `src/main/shifts/dispatcher.ts`) and its own data root. Paths not denied stay readable: other projects in the home
  folder and their `.env` files, for example. Nothing read leaves the Mac over the network, but what the worker reads
  goes to its model provider in its context, as in any session, and can reach the engineer through the reviewed
  result. Denying the whole home folder and allowing back only what a project's tools need is the stronger fence; it
  needs the source repository's `.git` (a linked worktree reads it), the toolchain folders (nvm, pnpm's store, caches)
  and a way to name more, so it is a separate decision.
- **Ignored files are outside the binding.** The result tree leaves ignored files out (dependencies, build output,
  caches), so the check runs over ignored content the worker could have changed in its turn (a patched dependency,
  say), and a leftover process the sweep missed could change it during the check without changing the tree. Running
  the check on a fresh checkout of the result tree, with the engineer's own dependency folders read-only, would close
  it; that changes what a check can use, so it is a separate decision.
- **Submodules are checked only empty.** The tree keeps a submodule as its commit id, never its files, so Orbit keeps
  each one HEAD records as recorded and refuses a result with anything in its folder (a checkout, even at that commit,
  loose files, a file or link in its place) before the check runs; a check that leaves something there binds nothing.
  A fresh worktree leaves every submodule folder empty, so a project whose check needs its submodules ends partial.
  Orbit runs no git inside a submodule folder: `git add` reads a checked-out submodule with a git of its own, which runs
  that submodule's `core.fsmonitor` hook outside the fence whatever the parent git is told (probed), and the worker can
  write that config. A new nested repository is refused the same way, and a `.gitmodules` telling git to ignore one
  hides nothing: the diff that finds it asks for every submodule. Cleaning up a handed-back workspace from its card
  reads no submodule either: one holding anything counts as uncommitted, so only the forced removal, which reads
  nothing inside, takes it.
- **No program the project's git config names runs for Orbit in a workspace.** A repository whose `core.hooksPath` is
  relative (husky sets `.husky/_`) points every git started in a linked worktree at hooks inside that worktree, which
  the worker can write. Probed: with a hook the worker could have written there, `git status`, `git add`, `git
  update-ref` and `git reset` run in the workspace each ran it as the engineer, outside the fence. A filter driver whose
  command reads the work tree (`sh ./tools/clean.sh`) is the same: the worker writes the script and the attributes that
  send its files through it, and `git add`, `git reset` and `git status` each ran it (probed). So every git Orbit starts
  on a shift's project runs with `core.hooksPath=/dev/null` and `core.fsmonitor=false` given as command-line config,
  which outranks the repository's own, and the git that reads a workspace's files (staging the result, the snapshot's
  reset, the cleanup's status and the removal, whose plain form runs a status of its own inside) also leaves every
  configured filter driver with no command (`workerGitEnv` and `workspaceGitEnv` in `src/main/shifts/workspace.ts`).
  Git then stores files as they are, so a project whose committed files a configured filter converts (Git LFS's,
  say) is refused at confirm and again at start: its result would store every such file changed. Supporting one would
  mean staging the result inside the fence, a separate piece of work. The same hooks and filters still run for the
  engineer's own git there, as in any checkout of that repository.
- **`/tmp` is writable.** Tools need it; it is shared with the Mac's other processes.
- **Codex itself is not sandboxed.** Only the commands it starts are; its own model calls and the MCP servers it
  starts run as Orbit's child. That is why the user's MCP servers are off for a worker, and why its only server is
  Orbit's relay, whose capability is checked against the attempt on every call.
- **The cutoff is a dispatch cutoff.** At "Stop starting work at" Orbit starts nothing new and interrupts a running
  worker. While Orbit is quit a worker's turn already under way runs to its end; the next launch checks it.
- **A start waits for folder access.** Starting a worker reads the project's repository: the folder, its repository's
  root and git folders (for a linked worktree, the main repository's) and any object store it borrows (a shared clone).
  Each start reads those afresh from the folder's `.git`, as Orbit's git progress reads do (`gitDataMayBeTouched`), and
  waits until macOS lets Orbit read each without asking, so no permission prompt appears while the engineer is away.
  Confirming, with the engineer there to answer, counts as reading a protected folder and records its access.
- **The source is read again at start.** A project whose repository or git folder is in `/tmp`, where a worker can
  write, is refused at confirm and again at start; so is one whose confirmed commit, or the folder at that commit, is
  gone by then, and one whose files a configured filter now converts. The item ends with that reason before any
  worker starts.
- **No tracker access for a worker in v1.** With the user's MCP servers off, a worker cannot read or update a ticket.
  An item from a thread has no ticket of its own; allowing an item's tracker server is a later, separate grant.
