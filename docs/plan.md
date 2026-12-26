# Plan a day in Orbit

Open **Plan** next to Home in either navigation layout. The composer at the bottom has its own
unsent draft. **Needs You**, **Working**, **Recent** and **Pinned** use the same sessions as Home.
A waiting side session opens directly. Recent distinguishes an idle session, a final reply and work
you marked done. A calendar selection never hides an unrelated decision.

## Before the first call

Under **Calendar sources**, choose **Draft calendar read**. Review the request and start it in a
session that already has permission to read the intended calendar and meeting notes. Return to Plan
to review the response to an unchanged request. For an edited request or another session, use
**Use reply → Use in day plan** on its row. Check the account, date, coverage and included calendars
before choosing **Confirm and save snapshot**. Repeat the read to bring in changes or late notes.

Plan works from reviewed snapshots. The session supplies the source identity, coverage and evidence.
Check these facts against the source before relying on them. Plan cannot independently detect a
provider disconnect, revocation or inaccurate response. It has no background connector or calendar
write access. Private time appears as busy. Exclusions hide details in Plan. Tell the provider to
exclude sensitive calendars before running the read if they must stay out of the session itself.

Use **Inbox** to draft a scoped request for overnight replies. Review the session result and import
it, or choose **Use reply → Add to workflow inbox** first. Edit each reply separately. **Draft a new
session** prepares a private review of just that conversation. Starting the unchanged draft binds its
new session when the provider assigns a link. You can also paste an existing session link. Use that
session for revisions and a fresh original check. Import the checked response and verify the account,
recipient and text before preparing a send request. Staging reserves that original against another
attempt. If delivery is uncertain, check the source before taking further action. Delivery requires
the provider to enforce authorization, current version and duplicate protection. Plan sends no mail.

## Between meetings

The rail uses Orbit’s schedule and time zone. Set local Plan hours if a schedule is unavailable.
Focus appears in open intervals on a fully covered day. Back-to-back calls stay adjacent. Choose a
meeting to hold it while the clock advances, then **Follow clock** to resume. Use **Ad hoc meeting**
without a calendar. Add a private note under **My next steps**. **Linked work** connects a session,
Site, group, task or another [Orbit object](linked-work.md). The checkbox below the brief links the
next new session to the selected meeting. Leave it clear to work independently.

After a call, review the evidence, owners and stated deadlines. Ambiguous claims, suggestions and
others’ promises stay separate. **Draft follow-up** puts one of your commitments and its citations
into the composer. Check the evidence before starting. Use **Focus & wrap-up** to resume an existing
session, review open promises or prepare a shift. An occupied composer keeps its current draft.

## Templates and local data

Use **Templates** to personalize instructions, sources, meeting types, cadence and detail. Installing
a draft starts no schedule and grants no permissions. The session and its connector control access.

Calendar snapshots, private notes, inbox excerpts and draft preferences are local to this Orbit
profile. **Use offline snapshot** pauses imports. **Revoke saved source** removes the local calendar
snapshots and blocks older responses. Identity mappings remain for stable links. Separate notes,
links, inbox drafts and the original session history have their own lifetimes. Manage provider access
at the provider.

## Fixture evaluation

| Scenario | Result and test |
| --- | --- |
| Advisory call ends at noon, next call at noon or 12:10 | With no gap the next call is selected. With ten minutes free, Focus offers the prior commitment. In both cases one click stages the same evidence without including the next client. See `tests/renderer/DayWorkspace.test.tsx`. |
| Sales inbox and a changed original | Three conversations keep independent edits. Changed originals block review and a repeated send review stays reserved. See `tests/renderer/Workflows.test.tsx`. |
| Product review with parallel work | With 20 parent sessions and 150 children a named change reads one row, classifies one family and renders one child. Two hidden updates cause zero reads while hidden and one catch-up. See `tests/renderer/Attention.test.tsx`. |
| Ad hoc review across Home and Plan | The note, selected meeting, link and unsent Plan draft survive navigation. Unlinking leaves the session discoverable. See `tests/renderer/Plan.test.tsx`. |
| Recurring calls and delayed evidence | Moved instances retain identity. Mirrored copies and repeated evidence are reconciled. Missing coverage suppresses gaps. See `tests/shared/planDay.test.ts`. |

**Handoff** should stay deferred. The ten-minute case already surfaces the action directly. In the
no-gap case, the user can select the previous meeting without losing access to the new one. Test
whether people miss commitments during consecutive calls before adding another destination.

**Preferred landing view** should stay deferred too. Switching between Home and Plan preserves
independent drafts. These fixtures establish recovery, but give no evidence of which view people
prefer at launch. Compare repeated first actions across real workdays before changing the default.
