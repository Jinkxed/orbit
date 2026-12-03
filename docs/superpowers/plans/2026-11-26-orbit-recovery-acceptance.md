# Orbit recovery (plan 4): acceptance results

Run on 2026-11-26 against the built app (`pnpm build`) on branch `build/recovery`, driven by `scripts/acceptance.ts` (`ORBIT_ACCEPT_SOURCE=codex pnpm acceptance 12 13 14`) through Playwright's Electron support, on fresh temp `ORBIT_HOME`s (`orbit-accept-uhQEWz` for 12 to 14, `orbit-accept-wYdS9P` for the step 14 rerun). `~/Documents/orbit` was never touched. Every run used Codex GPT-6.1 Terra (`gpt-6.1-terra`).

**Source provider deviation.** The plan names a Claude run for step 12. The Claude CLI login on this machine has expired, so the runs used `ORBIT_ACCEPT_SOURCE=codex`. The Claude path (transcript reader, `claude --resume` command, recovery from a Claude transcript) was not exercised live; it is covered by Task 1 and Task 2's recorded fixtures. The driver's default stays Claude: after `claude auth login`, `pnpm build && pnpm acceptance 12 13 14` runs it.

| Step | Result |
| --- | --- |
| 12. Crash mid-turn, clean quit mid-turn, turn finished while down: recovered or manual step, no duplicate run, nothing sent | PASS |
| 13. Message stored but not sent: "Delivery uncertain" after relaunch, nothing resent; Send again sends once; Dismiss resolves | PASS (simulated crash window, see below) |
| 14. Closed-tab goal found by file name and decision; marked done; still found | PASS |
| Suites: test (693), typecheck, build | PASS |

## Step 12: recovery after a crash or quit

**A. Crash (SIGKILL of the Electron main process).** Goal "Recovery", Codex run: "Run the shell command `sleep 30`. After it finishes, create the file crash.md ... reply with one short sentence that ends with the word RECOVERY-LONG." Once `sleep 30` was running (`tool.started`), the driver sent SIGKILL to the Electron main process it launched (pid 3418) and nothing else.

- Every descendant of the app, the codex app-server included, was gone 3 s after the kill: the app-server exits when its parent's pipe closes, so the turn dies with Orbit. No leftover process to clean up.
- The stored run stayed `running`. The provider record (`thread/read` on the driver's own app-server) showed one turn, status `interrupted`.
- After relaunch: run `interrupted` with "Orbit was closed while this run was active"; runs in the database 1 before and after; provider turns 1 before and after (nothing sent). The run log shows "Interrupted when Orbit closed", "Continue below to resume this session" and `codex resume 01a21920-d9fe-...` with Copy.

![crash relaunched](acceptance-shots/plan4-12-crash-relaunched.png)

**B. Clean quit (`app.close()`) mid-turn.** Same instruction for `quit.md`, quit while `sleep 30` ran, then waited 45 s (longer than the sleep) before relaunching. Quit disposes the app-server, so the turn died there too: 45 s later the record showed the turn `interrupted` and `quit.md` did not exist. After relaunch the run is interrupted with the manual step, runs 2 to 2, provider turns 1 to 1. This is the expected outcome for Codex: its turns run inside Orbit's own app-server, so a turn cannot finish while Orbit is closed. Whether a Claude CLI child finishes its turn after Orbit dies was not tested (login expired); if it does, the Claude path would recover it live.

![quit relaunched](acceptance-shots/plan4-12-quit-relaunched.png)

**C. A turn that completed while Orbit was down (simulated).** Since neither live path can produce it, a finished Codex run (answer "The recovery marker is RECOVERY-LONG-C.") was rewound in the database with the app closed: every event after its user message deleted (3 events), status set back to `running`, as if Orbit died after sending while the provider finished. After relaunch, reconcile read the thread, found the completed turn whose prompt matches the stored message, and recovered it: run `idle`, `hasOutput` true, a `message` event with `recovered: true` holding exactly the provider's answer, labeled "Recovered after restart" in the run log. Runs 3 to 3, provider turns 1 to 1.

![recovered](acceptance-shots/plan4-12-recovered.png)

## Step 13: delivery uncertain

Goals "Delivery A" and "Delivery B" each got one Codex run ("Reply with the single word ready for ..."), both settled `idle`. With the app closed, the driver wrote the crash window into the database: a stored user message ("Reply with the single word RESENT-ONCE." on A, "...NEVER-SENT." on B) and status `running`, exactly what `continueRun` leaves before the CLI write.

- After relaunch both runs are `interrupted` with a `delivery.uncertain` event; the run log shows the stored message, "Orbit cannot confirm this was delivered", the quoted text, and Send Again / Dismiss. Provider turns stayed at 1 for both: nothing was resent on launch.
- **Send again** (double-clicked) on A: one `delivery.resolved`, one re-sent user message, provider turns 1 to 2 with exactly one turn carrying "RESENT-ONCE", which completed with the answer "RESENT-ONCE". The run went `idle`, the buttons are gone, and no new run was created (runs 5 to 5).
- **Dismiss** on B: one `delivery.resolved`, provider turns stayed 1, run stays `interrupted`, buttons gone.

![delivery uncertain](acceptance-shots/plan4-13-delivery-uncertain.png)
![sent again](acceptance-shots/plan4-13-sent-again.png)
![dismissed](acceptance-shots/plan4-13-dismissed.png)

## Step 14: search

Goal "Findable": a Codex run created `quarterly-pricing-notes.md` (recorded as an artifact), and the decision "Use the Lattice vendor for the pilot." was recorded through the UI. The tab was closed from its context menu (goal `tabOpen` false, tab gone from the strip).

- Cmd+K "quarterly-pricing": group "Findable" with a File hit `quarterly-pricing-notes.md`.
- Cmd+K "Lattice vendor": a Decision hit with the full text. Enter opened the goal and reopened its tab.
- Mark done, close the tab again. Cmd+K "quarterly-pricing-notes.md": group "Findable, done" with the Done tag and the file hit; Cmd+K "Lattice" still finds the decision under the done goal.

![file hit](acceptance-shots/plan4-14-file-hit.png)
![decision hit](acceptance-shots/plan4-14-decision-hit.png)
![decision opened](acceptance-shots/plan4-14-decision-opened.png)
![done found](acceptance-shots/plan4-14-done-found.png)

## Findings for Chad (not changed)

1. **Claude path not run live.** Login expired; re-login, then `pnpm build && pnpm acceptance 12 13 14`.
2. **Live recovery cannot happen with today's providers.** The Codex app-server is Orbit's child and dies with it on a crash or a quit (observed), so a Codex turn never finishes while Orbit is closed (Claude untested); the recovered path is only reachable when the provider finished just before Orbit stored it. Step 12C exercises that path by rewinding the database. If recovery of long turns across a quit matters, the CLI would need to outlive Orbit (a detached process), which is an architecture decision.
3. **Step 13's crash window is simulated.** Killing the app in the microseconds between the stored message and the CLI write is not reproducible from a driver, so the database was written directly with the app closed. Everything after relaunch (reconcile, UI, Send again, Dismiss, the provider record) ran live.

## Threads archived

All Codex threads this acceptance created were archived (`thread/archive` on the bundled codex app-server):

- `orbit-accept-uhQEWz`: `01a21920-d9fe-7c22-bd56-d7bafc7e549d`, `01a21921-0819-7ea1-b230-1d63312d50d0`, `01a21921-ef09-7df1-bbe6-3b83382f18e4`, `01a21922-2326-7932-8ad3-f35593ff429c`, `01a21922-3032-7ca0-81be-c507be0a19d2`, `01a21922-836c-7021-9545-3d7e14bb9ca8`.
- `orbit-accept-wYdS9P` (step 14 rerun): `01a21923-7413-7ab2-9740-7c3e5a2d2cc4`.

## Claude rerun (2026-11-30)

After the Claude CLI login was renewed, `pnpm build && pnpm acceptance 9 10 11 12 13 14 15 16` ran with the default Claude source (answered and adopt runs on claude-haiku-5-5, comparisons on gpt-6.1-terra). All eight steps PASS; every Codex thread created was archived.

The first Claude attempt found three problems, fixed before the rerun:
- Step 11: a second opinion that ran in a fresh folder recorded its own `answer.md`, so the goal's Files list showed two "Review answer.md" buttons. Files from comparison runs now carry a "From second opinion" or "From review" tag and offer no Review, like the runs themselves.
- Steps 12 and 13: the script imports the Claude history reader directly, whose extensionless imports plain Node could not resolve. The script now runs with `scripts/ts-resolve.mjs`, as the bakeoff scripts do.
- Steps 15 and 16: launches for steps 9 to 14 ran the outside-session watcher unscoped, which listed the machine's real sessions into the test home; the privacy gate stopped both steps before any screenshot, and that temp home was deleted. Acceptance launches now set the test-only `ORBIT_OUTSIDE_WATCH=0` unless a step scopes the listing.
