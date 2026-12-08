> Goals note (Chad, 2026-12-08, TOOL-328): goals, their tabs, view and composer were removed from Orbit. Each agent's own /goal command replaces them. The engines behind them (handoff, second opinions and reviews, decisions, the files record and update lines) were removed the same day (TOOL-335), and so was their data: the goal tables and columns, and steps, whose instruction moved onto runs (TOOL-341). The goal sections below are kept as the original brief.

> Scope note (Chad, 2026-11-25): MVP covers Claude Code and Codex only. ChatGPT chat and Claude chat are out (merged into Codex / Claude Code for his use). Claude Cowork is not a target surface. Brief below is as received (drafted with ChatGPT), with dashes converted to house style.

# Personal AI Workspace
## Product design and build brief for Claude

### What I want

I want one personal Electron app for the work I do across ChatGPT, Codex, Claude chat, Claude Cowork, and Claude Code. When I come back to something a week later, I usually remember what I was trying to get done. I rarely remember the opening question, which app I asked, or what the session was called.

I want to open a tab called **Finish the vendor RFP**, see where I left off, and give the next step to whichever agent makes sense. The app should keep track of the conversations, files, decisions, and anything waiting on me. Keeping the board up to date should take care of itself.

### A day in the app

1. I create **Finish the vendor RFP**, give it a purple document icon, attach a workbook, and ask Claude to draft the answers. The app links the run to this goal when I start it.
2. I decide to leave the audit language unchanged. The goal records that decision and links it to the exchange where I made it.
3. In the same tab, I type "Check the answers against the workbook" and pick Codex. It receives the draft, the workbook, and my decision. The goal now shows both the draft and the check.
4. Codex needs my approval. The board moves the goal to **Needs you**, shows the exact action, and lets me answer. If another agent is still working, its activity stays visible. Once the approval clears, the card updates itself.
5. Tomorrow I open the purple tab again. I see what changed, what still needs an answer, and the current workbook. I can continue, get a second opinion, request a review, or mark the goal done.

### The three views

| View | What I see and do |
| --- | --- |
| Goal tabs | Each tab is an outcome I name. It has a custom icon, color, stable position, and short status. I can reorder tabs and switch between a top strip and a left rail. The selected goal, order, icons, and colors carry across layouts and restarts. Closing a tab takes it off the strip. The goal remains available on the board or through search. |
| Workstream board | One card per goal, with the same name, icon, and color as its tab. The default columns are **Ready**, **Working**, **Needs you**, **Ready to review**, and **Done**. A card shows the latest meaningful update and, when applicable, the decision I owe. Selecting a card opens the existing goal tab. I can mark work done or reopen it from either view. |
| Open goal | Put the current deliverable and next decision near the top. Below them, show active work, decisions, files, and a chronological work log with links to original conversations. Keep a single composer anchored at the bottom. Let me search by goal, decision, or filename across providers. |

### One composer, four actions

| Action | Expected behavior |
| --- | --- |
| **Continue with [last agent]** | Default to the agent that handled the last step I selected. Resume its original conversation when supported. If the goal has parallel runs, identify the selected run in the button so I know where my message will go. |
| **Hand off to...** | Keep my typed instruction and attachments when I switch agents. Start the next step with the goal, relevant decisions, current artifact versions, and outstanding questions. Link the new run to the step it follows. |
| **Get a second opinion** | Suggest a different provider and let me change it. Send the original question, source materials, and constraints. Withhold the first answer and summaries that reveal it. Show both answers side by side, labeled by provider. |
| **Review this work** | Send the selected answer or exact artifact version, its requirements, and any review instructions to the reviewer I choose. Show findings alongside the reviewed version. I can adopt selected suggestions as a new step. Keep the original available. |

### How status should work

Derive status from observable events. A running step makes the goal **Working**. An unresolved question or approval takes priority and moves it to **Needs you**. With two pending decisions, resolving the first leaves the second visible. When the last one clears, recompute from the remaining runs. When all active steps finish and there is an output for me, move to **Ready to review**. I decide when the overall goal is **Done**.

Show failures with the affected step and a recovery action. Working means live: a session shows as working only while its process runs (or, with no process signal, while its record keeps being written); one that has gone silent has stopped, and says where. A disconnected session is insufficient evidence that a job finished. Keep the summary understandable when several things are true, for example "Workbook check running · Draft ready."

### What the app needs to remember

- **Goal**: stable ID, title, icon, color, tab placement, completion state, and current artifact references.
- **Step and run**: instruction, originating step, selected action, provider and surface, available workspace or directory, native session reference or reopen link, status, timestamps, and artifacts produced. Distinguish the work requested from its execution attempts so a retry preserves the history.
- **Shared context**: objective, user decisions, constraints, open questions, and relevant artifact versions. Give each decision and artifact a source reference. Keep generated summaries distinguishable from decisions I actually made.
- **Approval**: requested action, requesting run, current state, and the provider's response. Route the answer to the run that asked. A repeated event or double click must not send another approval.
- **Handoff record**: which agent received which instruction and context. Show me what will cross providers and let me remove a file or decision. Carry only what belongs to the selected goal.

### Build approach

**First, prove the integration paths.** For ChatGPT, Codex, Claude chat, Claude Cowork, and Claude Code separately, verify what the installed product and documented interfaces actually support. Check starting a run, resuming it, locating an existing session, receiving status and approval events, supplying context, and reopening the original. Record what works against a real account. Make the distinction between invoking a model through an API and continuing my existing desktop conversation visible in the UI.

**Then build one complete path.** A reasonable starting stack is macOS, Electron, TypeScript, and SQLite. Keep the personal work index local. Give each provider a small adapter that exposes its verified capabilities. Start with goal tabs, the board, a goal detail screen, and persistence. Connect one verified execution path from each provider family and demonstrate a real handoff. Use labeled fixtures for UI development. When a surface offers only a manual path, support attaching the conversation and copying a prepared handoff, and label that path clearly.

**Then add comparison and recovery.** Add second opinions, version-specific reviews, approval routing where supported, reconnect behavior, and search. On restart, reconcile active runs from their saved references. An uncertain delivery should be visible and recoverable without automatically launching a duplicate run.

### Acceptance walkthrough

- Create one goal, give it a custom icon and color, move it between top and left layouts, then restart. It reopens with the same identity, order, work log, and files.
- Start work with one provider and continue with the other from the same tab. The recipient gets the correct artifact version and earlier decision. A separate goal's files stay out of the handoff. Both original conversations remain traceable wherever the provider supports reopening.
- With two agents active, trigger an approval on one. The board shows the decision and the other run's activity. Approve once, verify the correct run resumes, and verify the board updates without dragging a card.
- Request both a second opinion and a review of the same answer. Inspect the outgoing contexts. Only the reviewer receives the first answer. Both responses appear in the original goal, and accepting a suggestion preserves the version reviewed.
- Close the tab and find it again using a filename or a decision. Mark the goal done and reopen it. Verify that completion of an individual agent run never closes the goal by itself.
- Interrupt a run and restart the app. Confirm that it recovers the existing session or clearly identifies the manual recovery step. Demonstrate the working live paths and identify which surfaces still require a manual handoff.

The first version succeeds if I can leave a piece of work in Claude, pick it up in Codex the next day, and tell what happened and what needs me without finding the old chat or writing a recap.

---

## Decisions log

- 2026-11-25, Chad: Sessions started outside Orbit (Claude desktop, Codex app, terminals) are detected; Orbit suggests a goal and Chad confirms with one click. No silent auto-filing.
- 2026-11-25, Chad: Every goal gets its own home folder at `~/Documents/orbit/projects/<goal>/` for its files and outputs, so goals are not limited to code projects. Runs can still target an existing project folder (his desktop sessions mostly run in project folders); each run records the folder it ran in.
- 2026-11-25, Chad: Orbit drives the installed CLIs directly: `claude` in headless stream-json mode and `codex app-server` (ChatGPT-bundled binary). No Agent SDK, which avoids its third-party claude.ai-login restriction. No embedded terminals for v1 (reversed 2026-12-07, below).
- 2026-11-25, Chad: Decisions are inferred from a step's last message; if unclear, look them up through his connectors and ask him to confirm. Housekeeping model: compare Haiku vs Terra first (he expects Terra). Orbit is the front door; most work starts there. No approval prompts: run auto/yolo by default. Models: Opus 5.5 and GPT-6.2 Sol default, Astra 6.2 used often, others rare.
- 2026-12-02, Chad: Orbit owns its data path: `~/Library/Application Support/Orbit/Data` (goal home folders under its `projects/`), not `~/Documents`. An existing `~/Documents/orbit` moves there once with `pnpm move-data-root`, run with Orbit quit (it refuses when the new folder exists; `--replace` sets that folder aside, never deleting it); Orbit never reads `~/Documents` at launch (the in-app move at launch was dropped: it kept growing edge cases). Orbit asks for no Full Disk Access or folder access up front; when macOS blocks a session's tools from a guarded folder, the thread says which and opens Privacy & Security > Files and Folders.
- 2026-12-07, Chad (TOOL-302): Embedded terminals, "if it'll work natively with all providers". One terminal panel per session at the bottom of its thread view, opened from the thread's top row: the provider's own CLI on that session, or Chad's login shell in its folder. Codex's TUI joins the session live as a second client of Orbit's app-server (`codex resume <id> --remote`); Claude Code's and agy's resume the same id while Orbit's process steps aside (they allow one writer), and Orbit drives the session again when the TUI exits. node-pty in a utility process, xterm.js in the page. Terminals end with Orbit, inherit its privacy grants, and nothing they show is logged or kept. No terminal tabs, splits or profiles.
