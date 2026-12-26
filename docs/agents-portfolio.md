# Agents portfolio

Open **Agents → Overview** to check saved agents, provider jobs and their sessions. Switch to
**Templates** to create an agent or **ROI** to review the evidence for this week.

## Overview

**Needs you** shows drafts and revisions to review, failed or interrupted attempts, and sessions
waiting for a response. **Running** includes active work and background jobs. Personal assistants
such as the ChatGPT dot stay in **Personal Assistants**. **Ran this week** and **Idle** show recent
and inactive agents. A paused schedule can still have a result or need attention.

The amber count and bell include agents needing attention across all groups and filters. Select
a bell item to show its card. Use the provider and host filters to narrow the view, or the search
icon to find an agent. Drag cards together to create a named group. Use the group's menu to dissolve
it, or remove individual cards with their minus buttons. Groups with fewer than two members dissolve.

Choose **Manage agent** to edit a saved agent. Open **Review draft** for a new draft or
**Review revision** for pending changes. Check the settings before approving. The session count
on a card opens its recent conversations. Its shortcut prefers the session that needs you, then
the active session, then the latest linked session. Provider runs open in their source when linked.
For supported external agents or background jobs, **Migrate to Orbit** drafts an interview for a
paused agent. Check its instructions, project and trigger before approving. Manage the old job in its
source.

## Check a run

See [Edit a managed agent](using-orbit.md#edit-a-managed-agent) to approve a schedule or start a single run.

Check **Recent runs** for the outcome. **Handed off** confirms delivery to a session.
**Parent turn completed** confirms the parent finished responding. Open the linked conversation
to verify the result and check any side work. A quiet Slack check can finish without a model run.

Choose **Failed** on the card or in **Recent runs** to inspect the saved error, when available.
With Claude, Codex or Gemini as your default provider, **Investigate** starts a separate session
with the default model, Auto permissions and automatic delegation off. It uses the original
project when verified or Scratch with the failure report. Review any proposed repair in the composer. To try again, use **Run now** after the fix.

## Agent templates

Open **Agents → Templates** to browse Product, Sales, Executive and Productivity examples. Try **Decisions waiting on me** for an executive review or **Overnight inbox** to prepare replies in [Plan](plan.md). Select a template to inspect its full instructions, suggested sources and an example of what to verify in the first report. Edit the name and instructions and enter the sources and scope. Describe where to look without pasting credentials or confidential records. **Install as draft** saves the scope above the instructions and opens the new Orbit Managed agent.

Installation grants no access and starts no work. Check which sources your provider can read, choose a project folder and model, and review the saved instructions and Auto permissions before approving the revision. The templates request private reports. Their wording cannot enforce access limits. Leave the time blank for manual runs, or set a time to enable the schedule on approval. Clear **Enable schedule on approval** to keep it paused.

Each install has a new identity and revision history. Reopen it from **Agents → Overview** to edit, approve, duplicate, export or archive it. A later release can change the gallery only. To try a revised template, install another copy. File imports remain references.

### Refresh the bundled catalog

The sibling `orbit-agents` library maintains the source templates and their review checklist. From that checkout, run `node catalog.mjs` to generate a candidate. Inspect its complete text and diff before replacing `src/renderer/agents/templates.json` in an Orbit worktree. Run `node catalog.mjs /path/to/worktree/src/renderer/agents/templates.json` to check equality. Verify the worktree with the normal Orbit checks and exercise the gallery. Only the reviewed JSON ships. Orbit never fetches templates or uses their metadata to configure an agent.

## ROI

Open **Agents → ROI** to inspect estimated API cost, agent hours, time saved and net value for
this week in your work schedule’s time zone. Open **Assumptions** to set your hourly rate and minutes
saved per useful outcome after review time. Select an agent to see its evidence. Mark a completed result **Useful** after checking it.

Orbit estimates net value from confirmed useful outcomes and your assumptions, then subtracts
estimated API cost. ROI divides combined net value by combined API cost for the included agents.
The percentage stays blank when cost is zero or unknown. Agent hours measure active work separately.
Partial weekly history or missing cost attribution excludes an agent from the calculation. A full
recent history window within the week can still miss earlier runs. Provider and cloud activity stays
visible outside the estimate.
