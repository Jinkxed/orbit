# Agents portfolio

Home prioritizes work that needs attention. Agents answers three questions. What have I delegated? What happened this week? Was that work worth its cost?

## Overview

Overview uses Home’s title bands and status icons. Show ungrouped agents in horizontal sections in this order — Needs you, Running, Personal Assistants, Ran this week and Idle. Personal assistants such as the ChatGPT dot stay in their section as their status changes. Each heading shows an icon and card count. Hide empty sections after filtering. Within each section, show Orbit Managed cards newest first, followed by provider and cloud cards. Running also includes background jobs. Amber marks drafts and revisions to review, failed or interrupted runs and sessions waiting for a response, including side sessions. Blue marks a start or live work. Green shows activity this week. Slate means no activity this week. A paused schedule can still have a result or need attention.

Drag an agent onto another in **Overview** to create a named group. Orbit suggests the shared project folder when both cards have one. Drag more agents onto the group, click the name to edit it, or use the group menu to dissolve it. To remove one card, use its minus button or drop it on a status heading. Groups with fewer than two members dissolve. Filters only change which members are visible. Groups stay on this Mac and leave schedules, folders and ROI unchanged.

The amber count on the Agents tab covers every agent needing attention, regardless of groups or filters. Running work appears in Overview and adds nothing to the tab count. The bell lists the same agents with a reason until the issue clears. Selecting one reveals its card in Overview. An open draft stays in the editor until you close it.

Keep equal-height cards, one line of intent, weekly metrics and the folder and schedule. Review draft opens the editor. The settings icon opens management directly. The session count unfolds distinct conversations from recent history, including prior weeks. The shortcut opens the waiting session first, then the active session, otherwise the latest linked session. Quiet checks count toward the history limit but add no runs or sessions. A persistent session stays reachable even after its last dispatch leaves history. Provider runs open in their source when a link exists.

Lead each Orbit Managed card, including drafts, with the Orbit icon. Use the same mark on Home session cards started by a managed agent. A calendar or cloud identifies other sources. Keep the host in the Home tooltip and the agent's provider on its Overview card. On both Home and Agents, the Orbit filter combines with a host filter. Home remembers both choices and filters session families by the mark on their parent card. The existing search icon scopes to Agents and can reveal a filtered provider result. A card’s headline menu offers only metrics supported by its evidence. Retain refresh, import, source errors, cloud tasks, running jobs and links to their sessions. No duplicate search, date picker, project filter or creation button.

Choose **Failed** on an Orbit Managed card to see the latest attempt’s error at the top of the right panel. Select **Failed** in Recent runs to inspect a different attempt. Some older attempts have no saved error. **Investigate** opens a separate session using the default model and Auto permissions, with automatic delegation off. It asks for a diagnosis and next steps without rerunning the job. The session uses the original project when Orbit can verify its identity. Otherwise it starts in Scratch with the failure report.

Keep the regular prompt dock available. An agent interview has its own draft, tools and folder choice. On external agents and background jobs, **Migrate to Orbit** fills that composer with a request for a paused agent. Built-in personal agents such as the ChatGPT dot and jobs in their conversation have no migration action. Background jobs contribute their provider, kind and start time. Job labels can contain commands or prompts, so the interview asks what to reproduce. The interview starts when you send. Cloud and one-time tasks can have no schedule, so confirm the trigger during review. The user verifies the original instructions, schedule and project and handles any external cutover. No automatic activation or disabling.

## Agent templates

Open **Agents → Templates** to browse the bundled Product and Sales examples. Select a template to inspect its full instructions, suggested sources and an example of what to verify in the first report. Edit the name and instructions and enter the sources and scope. Describe where to look without pasting credentials or confidential records. **Install as draft** saves the scope above the instructions and opens the new Orbit Managed agent.

Installation grants no access and starts no work. Check which sources your provider can read, choose a project folder and model, and review the saved instructions and Auto permissions before approving the revision. The templates request private reports. Their wording cannot enforce access limits. Leave the time blank for manual runs, or set a time to enable the schedule on approval. Clear **Enable schedule on approval** to keep it paused.

Each install has a new identity and revision history. Reopen it from **Agents → Overview** to edit, approve, duplicate, export or archive it. A later release can change the gallery only. To try a revised template, install another copy. File imports remain references.

### Refresh the bundled catalog

The sibling `orbit-agents` library maintains the source templates and their review checklist. From that checkout, run `node catalog.mjs` to generate a candidate. Inspect its complete text and diff before replacing `src/renderer/agents/templates.json` in an Orbit worktree. Run `node catalog.mjs /path/to/worktree/src/renderer/agents/templates.json` to check equality. Verify the worktree with the normal Orbit checks and exercise the gallery. Only the reviewed JSON ships. Orbit never fetches templates or uses their metadata to configure an agent.

## ROI

Group agents under Orbit Managed, 3rd Party Agents and In the cloud. Keep Assumptions closed until the user opens it. Show weekly estimated ROI, net value, time saved and estimated API cost for the included Orbit agents. Divide their combined net value by their combined API cost. Leave the percentage blank when cost is zero or unknown. The sortable scorecard keeps agent runtime and human time saved separate. Show provider activity below it, outside the calculation. Click anywhere on an agent’s row to inspect the evidence in the right panel.

## Evidence and decisions

Use the work time zone and Monday boundary shared with agent hours. Only attempts dated this week contribute. Before a first run, show the schedule. Recent history can cross weeks. A full ten-entry window within this week cannot establish complete coverage. Show partial history in that case and exclude it from the return calculation. The same applies when cost attribution is missing. Never assign an entire persistent conversation’s cost to each attempt.

Open the right panel to inspect activity. A completed turn is eligible for the user's explicit outcome review. Minutes saved per useful result are net of review time. The hourly rate and minutes are local assumptions. Runtime describes compute activity and never counts as human time saved. Estimated net value equals confirmed useful outcomes times minutes per outcome times hourly rate divided by 60, less estimated API cost. With minutes set, an agent with priced attempts and zero confirmed results contributes its cost as a loss. Show the number of included agents and preserve unknowns. Provider records lacking usage or verified outcomes stay visible without invented returns.

Keep existing edit, test, export, archive and scheduling safeguards. Do not replace an unsaved revision on refresh. Keep the panel and portfolio independently scrollable above the composer.

## Later history decision

The initial view uses bounded recent records and local annotations. For reliable comparisons across busy weeks, accumulate per-agent totals before attempts age out, with coverage flags and the assumptions used. Decide on a retention horizon before enabling trend comparisons. No conversation retention change is required for the initial view.
