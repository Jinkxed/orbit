# Orbit: design

Date: 2026-11-25. Owner: Chad. Status: draft for approval.
Inputs: `docs/brief.md` (the product brief and decisions log), `docs/feasibility.md` (probe evidence).

## 1. Intent

Chad works across Claude Code and Codex and loses the thread when he returns to work days later. He remembers the goal, not the session, the app, or the opening question. Orbit is a personal macOS Electron app organized around **goals** ("Finish the vendor RFP"), not sessions. Each goal keeps its runs, decisions, files and pending approvals, its status updates itself, and the next step can go to either agent with the right context attached.

**v1 succeeds when** Chad can leave work in Claude, pick it up in Codex the next day, and see what happened and what needs him without finding the old chat or writing a recap.

## 2. Goals, non-goals, anti-goals

Goals (v1):
- Goal tabs, workstream board, open-goal view, persisted across restarts.
- Start, continue and hand off runs on Claude Code and Codex from one composer, on Chad's subscriptions.
- Approvals for Orbit-launched runs surface as "Needs you" and are answered in Orbit.
- Sessions started outside Orbit are detected and offered for filing under a goal.
- Second opinion and review actions.
- Restart recovery without duplicate runs.

Non-goals (v1): ChatGPT chat, Claude chat, Claude Cowork, ChatGPT dots (Kora); Windows/Linux; multi-user or sync; cloud Codex tasks; mobile.

Anti-goals (failure even if it works):
- A handoff carries another goal's files or decisions.
- A double click or repeated event sends a second approval or launches a duplicate run.
- Orbit marks a goal Done on its own, or reads a disconnected session as finished.
- Generated summaries are indistinguishable from decisions Chad actually made.
- Silent filing of outside sessions into goals.

## 3. Constraints

- Drive the installed CLIs directly: `claude` (headless stream-json) and `codex app-server` (JSON-RPC over stdio). No Agent SDK (its docs bar third-party products from offering claude.ai login), no API keys, no embedded terminals in v1.
- Use the codex binary bundled in ChatGPT.app (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`); the Homebrew 0.163 build sent a model the ChatGPT account rejects. Choose models from `model/list`.
- Never write to the official apps' private stores (`~/Library/Application Support/Claude/**`, `~/.codex/*.sqlite`). Orbit reads them; it writes only through the CLIs.
- Stack: TypeScript everywhere, Electron, SQLite, React with Chad's design system (`@section/design-system` in `../section/packages/design-system`, React 18/19 + Radix + lucide). No Express.
- Personal project, pre-launch, single user: no migration ceremony, no compat layers.

## 4. Verified integration surface

From `docs/feasibility.md`, all probed against Chad's real accounts on 2026-11-25:

| Capability | Claude Code | Codex |
|---|---|---|
| Start run, subscription auth | `claude -p --input-format stream-json --output-format stream-json --verbose` | `codex app-server`, `thread/start` + `turn/start` |
| Multi-turn in one live process | yes | yes, plus `turn/steer`, `turn/interrupt` |
| Resume a past session | `--resume <id>` | `thread/resume` |
| Approvals to Orbit | `--permission-prompts host --permission-prompt-tool stdio`; `can_use_tool` control requests, allow and deny both verified | server requests `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, etc.; accept verified |
| Find sessions made elsewhere | desktop metadata `claude-code-sessions/**/local_*.json` (`cliSessionId`) + transcripts `~/.claude/projects/*/<id>.jsonl` | `thread/list`; rollouts `~/.codex/sessions/**` |
| Orbit's runs visible in official app | only via Claude desktop's "Import Claude Code sessions" flow | yes, automatically in the Codex sidebar |
| Unread state shared | not tested | yes (`thread_read_receipts`) |
| Live progress shown in official app | not tested | no; official app shows finished state only |
| Typed protocol | stream-json events (untyped) | `codex app-server generate-ts` |

## 5. Approaches considered

1. **Drive installed CLIs directly (chosen by Chad).** Same binaries Chad uses in a terminal, so no SDK terms question; approvals work over the same stream (verified). Cost: the Claude stream-json protocol is less documented than the SDK, so the adapter owns more parsing.
2. **Claude Agent SDK.** Cleanest code (`resume`, `canUseTool` built in), but the SDK docs say third-party products may not offer claude.ai login; rejected.
3. **Embedded terminals (xterm + pty).** Native experience, but status and approvals would be scraped from screen output, making "Needs you" and handoffs fragile; rejected for v1.

## 6. Decisions Chad made

- MVP surfaces: Claude Code and Codex only.
- Outside sessions: Orbit detects them, suggests a goal, Chad confirms with one click; never auto-filed.
- Every goal gets a home folder at `~/Documents/orbit/projects/<goal-slug>/` for its files and outputs; a run may instead target an existing project folder, and each run records the folder it used.
- Drive the installed CLIs directly.
- **Orbit is the front door.** Nearly all work starts in Orbit; the official apps are occasional. Outside-session detection stays (suggest, Chad confirms) but is a late, light feature. Continuing an outside session from Orbit is allowed only when it is idle.
- **Decisions are inferred from the end of a step.** The last message of a run usually carries the decision; Orbit proposes it as a decision candidate. When the last message doesn't make it clear, the housekeeping model looks it up through Chad's connectors (Slack, Linear, Gmail, Granola, Drive, as configured) and asks Chad to confirm its proposed wording. Candidates stay labeled "generated" until Chad confirms; confirmed ones are "Chad's decision". Chad can also record one directly.
- **Housekeeping model calls are allowed.** Used for decision candidates, the card's latest-update line, step titles, and goal suggestions. Model chosen by a bake-off between Claude Haiku and GPT-6.1 Terra before wiring it in (Chad expects Terra to win). Codex housekeeping threads run `ephemeral: true`, which keeps them out of the Codex sidebar (verified). Output is always labeled generated.
- **No approval prompts by default.** Claude runs `--permission-mode auto`; Codex runs `approvalPolicy: "on-request"` with `approvalsReviewer: "auto_review"` and a `workspace-write` sandbox. Both verified to complete writes with no prompt to Orbit. A per-goal "full access" switch maps to Claude `bypassPermissions` and Codex `approvalPolicy: "never"` + `danger-full-access`. The approval path stays built for the rare escalation these modes still raise, and "Needs you" is driven mostly by questions the agents ask (Codex `item/tool/requestUserInput`, Claude questions).
- **Models:** defaults Claude Opus 5.5 (high effort) and Codex GPT-6.2 Sol. The composer picker lists GPT-6.2 Astra next to the defaults; Fable, Sonnet and the rest sit under "More". Each run records model and effort.
- Everything in `docs/brief.md` stands unless changed above: three views, four composer actions, status rules, data model, acceptance walkthrough.

## 7. Architecture

```
Electron main process
  Store (SQLite, ~/Documents/orbit/orbit.db)
  Run supervisor ── ClaudeAdapter ── spawns `claude` per live run (stream-json)
                 └─ CodexAdapter  ── one long-lived `codex app-server` (JSON-RPC)
  Watchers ── ~/.claude/projects, Claude desktop session metadata, codex thread/list
  Status engine (pure function: events -> goal status)
  Context builder (handoff / second opinion / review packets)
        │ typed IPC
Renderer (React + @section/design-system)
  Tabs (top strip | left rail) · Board · Open goal · Composer · Approval cards
```

**Provider adapter interface** (both implement it; capabilities flags let the UI hide what a provider can't do):
`start(run)`, `send(run, message)`, `resume(nativeRef)`, `interrupt(run)`, `answerApproval(approvalId, decision)`, `listExternal()`, `readTranscript(nativeRef)`, `reopenLink(nativeRef)`, emitting normalized events: `run.started`, `message`, `tool.started`, `approval.requested`, `approval.resolved`, `artifact.written`, `run.completed`, `run.failed`, `heartbeat`.

**Claude adapter:** one `claude` process per live run, launched in the run's folder with `--session-id <uuid>` (Orbit picks the id up front, so the native reference exists before the first event), `--permission-prompts host --permission-prompt-tool stdio`, after an `initialize` control request. Idle runs exit; continuing uses `--resume`. Reopen link: the session can be imported into Claude desktop, or resumed in a terminal with `claude --resume <id>`.

**Codex adapter:** one long-lived `codex app-server` child; threads per run; `clientInfo.name = "orbit"`; approval server requests mapped to Approval rows keyed by JSON-RPC request id. Threads appear in ChatGPT's Codex sidebar automatically.

**Status engine:** a pure, unit-tested function from a goal's runs and approvals to one of Ready / Working / Needs you / Ready to review / Done plus a composite summary line ("Workbook check running · Draft ready"). Precedence per the brief: pending approval > running > finished with output > ready. Done only by Chad. A run with no events for N minutes shows "Last seen working <time>", never "finished."

**Context builder:** assembles a handoff packet from the goal only: objective, Chad's decisions (marked as his), constraints, open questions, and artifact versions (path + content hash). Shown to Chad as an editable preview before sending; he can remove items. Second opinion strips the first answer and any summary derived from it; review includes the exact artifact version. Packets are delivered as the first user message plus file paths inside the run's folder.

**Artifacts and versions:** files live in the goal folder (or the run's project folder); Orbit records path + SHA-256 + producing run per version. A review references a hash, so later edits don't change what was reviewed.

**Outside sessions:** watchers list new Claude transcripts and Codex threads not launched by Orbit. Orbit proposes a goal by matching folder first (goal folders and the folders of recent runs), then title/first message; Chad confirms or dismisses. Filed sessions are observed (tail transcript for status), not driven; their approvals stay in the official app.

**Recovery:** every run row stores its native reference before the first send. On restart, Orbit reconciles: Codex via `thread/read`/`thread/resume`; Claude via transcript tail and `--resume`. An in-flight send with no acknowledgment is marked "delivery uncertain" with a manual retry, never auto-resent.

## 8. Data model (SQLite)

`goals` (id, title, slug, icon, color, tab_position, tab_open, layout prefs, done_at, home_folder) · `steps` (id, goal_id, instruction, action kind, parent_step_id) · `runs` (id, step_id, provider, model, effort, permission_profile, folder, native_ref, origin orbit|external, status, started_at, last_event_at, ended_at, output_seen_at) · `events` (run_id, seq, type, payload) · `decisions` (goal_id, text, state candidate|confirmed|dismissed, made_by chad|generated, source run/event, evidence links) · `artifacts` + `artifact_versions` (path, sha256, run_id) · `approvals` (id, run_id, provider_request_id unique, action, state, answered_at) · `handoffs` (step_id, packet json, removed items) · `external_sessions` (provider, native_ref, folder, suggested_goal_id, state). Full-text search over goal titles, decisions and filenames via SQLite FTS5.

## 9. Build order

1. Skeleton: Electron + React + design system + SQLite store, goal tabs (both layouts), board, open-goal view on labeled fixtures; persistence across restart.
2. Codex adapter end to end (start, stream, approve, resume) behind the adapter interface.
3. Claude adapter end to end, same contract tests as Codex.
4. Status engine wired to live events; questions and approvals UI with id-based dedupe.
5. Housekeeping model bake-off (Haiku vs Terra) on real Orbit transcripts: decision candidates, update lines, step titles. Chad picks the winner from side-by-side output.
6. Decision candidates, connector lookup and confirm flow.
7. Handoff: context builder + preview; Claude to Codex and back (acceptance case 2).
8. Second opinion and review.
9. Restart recovery and "last seen working"; search.
10. Outside-session detection and suggest-to-file.

## 10. Testing

- Status engine and context builder: pure unit tests covering the brief's cases (two pending approvals, parallel runs, disconnect is not completion, second opinion withholds first answer, cross-goal leakage).
- Adapter contract tests against recorded event fixtures, plus a live smoke per provider using a scratch folder and the cheapest model.
- Acceptance walkthrough from the brief, run by hand against real accounts before v1 is called done.

## 10a. Calls made by Claude (correct if wrong)

- **Leaving Ready to review:** a goal enters Ready to review when all active runs have finished and at least one produced a final answer or artifact Chad hasn't seen. Opening the goal and viewing that output records `seen_at` on the run; the status engine treats seen output as reviewed and the goal returns to Ready. Data model gains `runs.output_seen_at`.
- **Artifacts:** in a goal home folder, every file a run writes is versioned. In an existing project folder, Orbit versions files written through the agents' edit tools and records a git diff summary for the run, not every touched file; Chad can pin any file as the goal's current deliverable.
- **Outside-session history:** on first launch Orbit scans the last 30 days of Claude and Codex sessions for filing suggestions; after that it watches for new ones. Older history stays searchable on request, not suggested.

## 11. Left to the builder

Electron scaffolding tool, IPC library, SQLite binding, how the design system package is consumed from `../section` (workspace link vs copied tokens), event retention, exact heartbeat timeout, goal slug rules, icon set (lucide is in the design system).
