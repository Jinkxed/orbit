# Orbit outside sessions (plan 5): acceptance results

Run on 2026-11-26 against the built app (`pnpm build`) on branch `build/outside`, driven by `scripts/acceptance.ts` (`ORBIT_ACCEPT_SOURCE=codex pnpm acceptance 15 16`) through Playwright's Electron support, on a fresh temp `ORBIT_HOME` (`orbit-accept-QaGeLc`). `~/Documents/orbit` was never touched. Outside Codex threads were made on Codex GPT-6.1 Terra (`gpt-6.1-terra`).

**Privacy.** The app under test never listed Chad's real sessions. Every plan 5 launch sets `CLAUDE_PROJECTS_DIR` and `CLAUDE_DESKTOP_SESSIONS_DIR` to folders inside the temp home, and `ORBIT_OUTSIDE_CODEX_CWD` (new, test only) to the two goal home folders plus one scratch folder; the Codex listing passes these to `thread/list` as its `cwd` filter (probed live first: a filter on an unused folder returns 0 threads). Before any screenshot the driver checks that every stored outside session is one it made and stops otherwise. All three runs stored exactly the sessions the driver made.

**Claude deviation.** The Claude CLI login on this machine has expired, so the Claude session is a scrubbed transcript (placeholder text, fresh uuid, `entrypoint: cli`, cwd = goal A's home folder) in the temp projects folder. No live Claude turn ran; Claude filing and continuing were not exercised live.

| Step | Result |
| --- | --- |
| 15. Outside Claude and Codex sessions listed with "Same folder as <goal>"; nothing filed until the click; filing the Codex one shows its answer, labeled "Started in the Codex app" | PASS |
| 16. Dismissed session stays hidden after a rescan; a new Codex thread archived outside Orbit leaves on the next scan; the filed session continued from Orbit after 2 quiet minutes, exactly one new turn | PASS |
| Suites: test (809), typecheck, build | PASS |

## Step 15: listed, then filed on a click

Goals "Outside A" and "Outside B" were created first (their home folders are `<ORBIT_HOME>/projects/outside-a` and `outside-b`, checked against the app's own values). With the app closed, the driver made, outside Orbit:

- a scrubbed Claude transcript whose cwd is Outside A's folder;
- a real Codex thread `01a2197e-ab2d-...` on its own app-server (`clientInfo.name` "acceptance", Terra, read only sandbox) in Outside B's folder, one turn: "Reply with one short sentence that ends with the word OUTSIDE-CODEX. Do not run any commands.", completed;
- a second Codex thread `01a2197e-bed3-...` in a scratch folder no goal owns (used in step 16).

On launch the watcher listed all three. The Board shows "Outside sessions 3": the Claude row "Same folder as Outside A", the Codex row "Same folder as Outside B", the scratch row "No suggestion" with "File under a goal" disabled. External runs in the database before any click: 0.

![listed](acceptance-shots/plan5-15-listed.png)

Clicking "File under Outside B" created one external run (external runs 0 to 1), the session row went to `filed` with that run, and the thread's last turn was imported: run `idle`, `hasOutput` true, events user message plus answer "I am ready to help OUTSIDE-CODEX." The run log reads "Codex · Started in the Codex app", "Finished in the Codex app", "Session started 3:14 PM", "Approvals for this session are in the Codex app", and `codex resume <id>` with Copy. The composer says "Active in the last 2 minutes" with Continue off. The Claude and scratch rows stayed `new`.

![filed](acceptance-shots/plan5-15-filed.png)

## Step 16: dismiss, archive sweep, continue

Relaunched on the same home.

- **Dismiss.** Dismiss on the Claude row stored `dismissed`. The driver then touched the transcript's mtime so the next scan lists it again, and called `outside.scan()`: the row stayed hidden and stored `dismissed`.
- **Archive sweep (live check of `thread/list { archived: true, includedThreadIds }`).** The scratch thread was stored `new`; the driver archived it on its own app-server and called `outside.scan()`. Its row was deleted (stored `new` before, absent after) and gone from the list. This confirms the Task 2 open question: the local app-server honors `archived: true` together with `includedThreadIds`.

![dismissed and swept](acceptance-shots/plan5-16-dismissed-swept.png)

- **Continue after 2 quiet minutes.** At open the composer said "Active in the last 2 minutes"; with the message typed, Continue stayed off until the quiet period passed in real time (record activity 20:14:26Z, enabled at 20:16:26Z after 105 s of waiting; nothing faked). Continue was double-clicked. The run took the session over (`external.driven`, model `gpt-6.2-sol`, `defaultModel: true`), the provider record went from 1 to 2 turns with exactly one carrying the new message, the answer was "This reply ends with OUTSIDE-CONTINUED.", the run is `idle`, and Outside B still has one run. The log shows "Continued in Orbit on GPT-6.2 Sol, the default model (the outside model is not recorded)".

![continued](acceptance-shots/plan5-16-continued.png)

At the end the driver archived every Codex thread it made (both in this run, plus the four from two earlier attempts below). The second archive of the already archived scratch thread logs "no rollout found", which is expected.

## Earlier attempts (driver fixes, no product change)

1. Step 15 read the filed run before filing finished importing the turn (filing creates the run, then reads the thread). The driver now waits for the import.
2. Step 16 waited for Continue to turn on before typing; Continue also needs text, so it never did. The driver now types first.
3. Step 16 tried to pick Terra for the continue; the model picker is locked on continue by design (Task 4 ruling: an outside session's model is unknown, so Orbit continues on the provider default and says so). The driver now records the locked model instead.

## Findings for Chad (not changed)

1. **Continue runs on GPT-6.2 Sol, not the outside session's model.** The thread was made on Terra; Orbit cannot read the model from the record, so the continued turn used the default and the log says so. If continuing on the session's own model matters, Codex's `thread/read` would need to expose it (or Chad picks before continuing, which the picker does not allow today).
2. **Claude path not run live** (login expired). After `claude auth login`, a live Claude outside session can be checked the same way.

## Claude rerun (2026-11-30)

After the Claude CLI login was renewed, `pnpm build && pnpm acceptance 9 10 11 12 13 14 15 16` ran with the default Claude source (answered and adopt runs on claude-haiku-5-5, comparisons on gpt-6.1-terra). All eight steps PASS; every Codex thread created was archived.

The first Claude attempt found three problems, fixed before the rerun:
- Step 11: a second opinion that ran in a fresh folder recorded its own `answer.md`, so the goal's Files list showed two "Review answer.md" buttons. Files from comparison runs now carry a "From second opinion" or "From review" tag and offer no Review, like the runs themselves.
- Steps 12 and 13: the script imports the Claude history reader directly, whose extensionless imports plain Node could not resolve. The script now runs with `scripts/ts-resolve.mjs`, as the bakeoff scripts do.
- Steps 15 and 16: launches for steps 9 to 14 ran the outside-session watcher unscoped, which listed the machine's real sessions into the test home; the privacy gate stopped both steps before any screenshot, and that temp home was deleted. Acceptance launches now set the test-only `ORBIT_OUTSIDE_WATCH=0` unless a step scopes the listing.
