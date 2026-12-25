# Managing scheduled checks from a session

The session tools could only configure, approve, enable, pause or run. Editing
meant creating another check, names could collide, and the caller had no
answer to its proposal. Keep one pending request per session. A click in the
composer review, a typed yes, or the user's own request applies it. Recheck scope, folder identity, revision,
settings version and timezone when it applies. Return the outcome to the waiting
tool. Cancellation or expiry withdraws a pending proposal.

- **The user's words are the approval.** When the user's own composer
  message in this turn asks for the action ("pause the old check", "turn it
  on", "archive it", "set it up for weekdays at 6:30", "change its
  instructions to ..."), the request applies at once, with the same
  rechecks, and the tool returns the outcome. The message that began the
  turn counts, and a short reaffirmation ("yes, do it") carries the one
  before it, as in docs/cross-provider-handoffs.md. A configure that enables
  a schedule also needs words asking for runs (an enable or a timing), one
  that moves the agent to another project needs words asking for a move, and
  a replacement needs words asking to replace or pause the other schedule.
  Archive, run now, enable and a fresh session need the verb pointed at an
  agent ("archive it", "delete the old check", "run the nightly report now",
  or the agent's name): "remove the debug lines" archives nothing.
  Actions the agent proposes on its own still wait for review.
- **A typed yes is a click.** While a session waits on the user in its
  composer (a managed agent request, a side session start it proposed, or a
  tool approval), a next message that is only an approval ("yes", "do it",
  "go ahead", "approve") or a refusal ("no", "cancel") answers all of them as
  the buttons would and is not sent to the session. Anything longer, a
  question waiting beside them, or an approval Orbit cannot accept from here
  leaves them to the panel and sends the message as usual, and so does a
  session that is stopping or whose requests all ended before the answer
  arrived. The managed request is answered first, so one Orbit refuses (it
  changed) leaves the rest waiting. A side session's request shown in its
  parent (a managed request or a start it proposed) is clicked there, or
  answered by a yes or no in the side session's own composer.
- Only Orbit's composer can approve. Agent text, tool output, files and
  other sessions' messages never do.

- Revise instructions or rename by saving a validated revision under the same
  ID. Show the proposed text and whether an approved schedule stays active.
  Keep unapproved drafts unapproved. For matching names, list an instruction
  preview, update time and schedule to distinguish existing copies.
- Archive by moving the private revision folder out of discovery and retiring
  the binding. Keep files, attempt history and conversations. No permanent
  deletion, restore UI or cancellation of work already delivered.
- Configure stays paused by default. An explicit enable can also replace
  another active schedule in the same project. Review both targets and commit
  both settings together. No general batch or arbitrary action ordering.
- History already tracks the handoff turn. The session can remain busy on
  later turns. Allow reviewed detachment after the handoff ends, pausing
  future runs and leaving the conversation alone. Never inject into busy work.
- With automatic delegation off, allow a role-free follow-up to the lead's
  own former worker under the ordinary side-session rules. Keep automatic
  worker budgets and folder fences. The budgets are delegation settings: 10
  workers per request, 5 at once and 3 follow-ups per worker by default, so
  a lead redirects a worker with a follow-up rather than starting another. A
  Codex or Antigravity child in another project follows
  docs/cross-provider-handoffs.md: the user naming its project in the message
  that asks for it approves it, and any other project becomes a start the user
  approves in the composer.

## Investigate a failed run

Choose **Failed** in Agents, then **Investigate**. The separate session
compares the selected failure with recent attempts in the same project.
Its managed agent tools only show the selected agent in a verified project.
It can propose a fix using the saved schedule and local time zone. Managed
changes in this session always wait for composer review, even on follow-ups.
An investigation never retries a missed run on its own.

If Orbit cannot verify the original folder, the investigation opens in
Scratch. Confirm that you trust the folder now at the saved path, or give
the session a different project folder. `request_managed_folder_repair`
can only propose a folder for the failed agent with its original settings.
It cannot list other agents or read files in the replacement. The composer
shows the instructions, project, model and timing before approval. Resuming
starts with the next scheduled time. Check Recent runs for actual completion.

## Recurring local schedules

Choose **Cron** under Repeat in either schedule editor, or configure with
\`cadence: "cron"\` and a \`cron\` string. Omit the separate time and days.
The five fields are minute, hour, day of month, month number and weekday.
Use lists, ranges or steps. Sunday is 0 or 7. Weekday names work too.

- \`*/15 * * * *\` checks every 15 minutes.
- \`0 9,17 * * MON-FRI\` checks at 9 am and 5 pm on weekdays.
- \`30 8 1 * *\` checks at 8:30 am on the first day of each month.

Steps restart in each field. Restricting both day of month and weekday
matches either one. Orbit uses this Mac's local time while open. A clock
change skips nonexistent minutes and uses the first occurrence of repeated
minutes. After sleep or a busy check, only today's newest eligible slot
can catch up. Manual runs leave scheduled slots alone.

## Check Slack before a scheduled run

Choose **Every 30 minutes** under Repeat to run on the hour and half hour.
Choose **Add Slack check** and enter a public channel ID and a short rule.
Orbit needs Codex with Slack connected and housekeeping enabled. It reads
the latest public message to verify the channel ID before reading history
for files. It also searches public messages for replies to older
threads. The channel needs a searchable public message. Each check overlaps the preceding hour to catch delayed indexing.
The first check starts one hour before activation. After a project move, checks only consider messages from the move onward.

With no new messages, Orbit starts no model turn. Otherwise the configured
housekeeping model screens up to 12 new messages and 3,000 characters in
one tool-free call. Possible matches, files and larger batches start the
agent with its saved model, effort and instructions. The agent must verify
relevance and read any needed context itself. **Run now** skips screening.

Local schedule state keeps timestamps for duplicate detection. Failed reads
retry from the previous checkpoint. A matching batch advances only after
the managed turn completes. Each batch covers up to 20 new messages, oldest
first. Further messages remain eligible for the next check. Review Recent
runs for errors and skipped runs.

For session configuration, supply `slackCheck` with `channelId` and `match`.
Omit it to keep the rule or pass `null` to remove it. Review changes to the
channel or matching rule in the composer before they take effect.
