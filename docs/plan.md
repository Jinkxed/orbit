# Plan a day in Orbit

Open **Plan** next to Home in either navigation layout. The composer at the bottom has its own
unsent draft. **Needs You**, **Working**, **Recent** and **Pinned** use the same sessions as Home.
A waiting side session opens directly. Recent distinguishes an idle session, a final reply and work
you marked done. A calendar selection never hides an unrelated decision.

## Before the first call

In the day rail, choose **Enable Calendar Agent**. Orbit creates an Orbit Managed
agent from the **Calendar Agent** template with your default provider and starts a read now and
on the hour while Orbit is available. The default must be an available provider that supports
managed agents. In **Settings → Providers → Default model**, choose Claude, Codex or Gemini.
Automatic reads request only calendar events and settings using existing access. Inspect the
conversation, edit the schedule or pause the agent in **Agents**. The unedited template in **Agents → Templates**
offers the same Enable action. Orbit reuses a single untouched, unconfigured copy when available.
New schedules prefer your provider’s housekeeping model at medium effort when supported. If that
model is unavailable, Orbit uses the usual model selection for that provider. Re-enabling the
original hourly agent keeps the model and effort you saved.

Plan imports today's completed response when you view Plan. It keeps your calendar exclusions,
private notes and existing meeting links. If access fails or the account changes, check the managed
session. **Calendar sources · Saved only** means automatic updates are linked to another account.
You can still view saved snapshots for the selected account. To switch sync accounts, pause the
Calendar Agent in **Agents**, select the new account in Plan, then choose **Enable Calendar Agent**
from the unedited template in **Agents → Templates**.
To review a response manually, choose **Use reply → Use in day plan** on a session,
check the account, date, coverage and included calendars, then **Confirm and save snapshot**.

The session supplies source identity, coverage and evidence. Check these against the source before
relying on them. Private time appears as busy. Exclusions hide details in Plan. Limit access at the
provider if sensitive calendars must stay out of the agent session itself.

Ask the Plan composer for a one-time inbox review, or set up **Overnight inbox** under
**Agents → Templates** for regular checks. On a structured reply from that agent, choose
**Use reply → Review inbox replies** and import the result. Edit each reply separately. **Draft a new
session** prepares a private review of just that conversation. Starting the unchanged draft binds its
new session when the provider assigns a link. You can also find an existing session by title. Use that
session for revisions and a fresh original check. Import the checked response and verify the account,
recipient and text before preparing a send request. Staging reserves that original against another
attempt. If delivery is uncertain, check the source before taking further action. Delivery requires
the provider to enforce authorization, current version and duplicate protection. Plan sends no mail.

## Between meetings

Plan uses explicit Google Calendar working hours for the day when the connected provider can read
them, including breaks and days off. Otherwise it uses Orbit’s work schedule, then local Plan hours.
The day rail shows the hours and time zone directly. Select the hours to edit them when using
local Plan hours. All times use the Orbit schedule time zone or the Mac's local zone.
Focus appears in open intervals on a fully covered day. Back-to-back calls stay adjacent. Plan follows the clock each
time you open it. Select another item to browse, then choose **Back to now** to resume. Use **Ad hoc meeting**
without a calendar. Add a private note under **My next steps**. **Linked work** connects a session,
Site, group, task or another [Orbit object](linked-work.md). Choose **Add task** there and press Enter to save.
Each task you add and each session you start in Plan links to the selected meeting, Morning work,
Focus interval or Wrap-up. Select that moment again to find the work or use **Linked work** to unlink it.
Private busy blocks and unavailable selections stay unlinked. A commitment follow-up keeps its
original meeting unless you clear its link.

After a call, review the evidence, owners and stated deadlines. Ambiguous claims, suggestions and
others’ promises stay separate. **Draft follow-up** puts one of your commitments and its citations
into the composer. Check the evidence before starting. Choose the question under the heading to draft a request
for the selected date and time. You can edit it before sending or ask the composer to find a
session. Private notes stay out of the request. An occupied composer keeps its current draft.

## Templates and local data

Find **Overnight inbox**, **Focus follow-up**, **End-of-day wrap-up** and earlier saved Plan
templates in **Agents → Templates**. Personalize the instructions and scope before installing a
draft. Saving a draft starts no schedule and grants no permissions. The session and its connector control access.

Calendar snapshots, private notes, inbox excerpts and draft preferences are local to this Orbit
profile. Open **Calendar sources** to switch accounts or choose which calendars show details.
Choosing **No active calendar** hides imported meetings without deleting them or pausing the agent.
Manage sync in **Agents** and provider access at the provider.

## Fixture evaluation

| Scenario | Result and test |
| --- | --- |
| Advisory call ends at noon, next call at noon or 12:10 | With no gap the next call is selected. With ten minutes free, Focus offers the prior commitment. In both cases one click stages the same evidence without including the next client. See `tests/renderer/DayWorkspace.test.tsx`. |
| Sales inbox and a changed original | Three conversations keep independent edits. Changed originals block review and a repeated send review stays reserved. See `tests/renderer/Workflows.test.tsx`. |
| Product review with parallel work | With 20 parent sessions and 150 children a named change reads one row, classifies one family and renders one child. Two hidden updates cause zero reads while hidden and one catch-up. See `tests/renderer/Attention.test.tsx`. |
| Ad hoc review across Home and Plan | The current meeting, its note, link and unsent Plan draft survive navigation. Unlinking leaves the session discoverable. See `tests/renderer/Plan.test.tsx`. |
| Recurring calls and delayed evidence | Moved instances retain identity. Mirrored copies and repeated evidence are reconciled. Missing coverage suppresses gaps. See `tests/shared/planDay.test.ts`. |

**Handoff** should stay deferred. The ten-minute case already surfaces the action directly. In the
no-gap case, the user can select the previous meeting without losing access to the new one. Test
whether people miss commitments during consecutive calls before adding another destination.

**Preferred landing view** should stay deferred too. Switching between Home and Plan preserves
independent drafts. These fixtures establish recovery, but give no evidence of which view people
prefer at launch. Compare repeated first actions across real workdays before changing the default.
