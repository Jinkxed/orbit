# Orbit core (plan 1): acceptance results

Run on 2026-11-25 against the built app (`pnpm build`) on branch `build/core`, driven by `scripts/acceptance.ts` (`pnpm acceptance`) through Playwright's Electron support. Every launch used a fresh temp `ORBIT_HOME` (`/private/var/folders/.../T/orbit-accept-fG8MBW`); `~/Documents/orbit` was never touched. Live runs used Claude Opus 5.5 (`claude-opus-5-5`) and Codex GPT-6.2 Sol (`gpt-6.2-sol`) via the bundled ChatGPT codex. All three Codex threads the run created were archived at the end (`thread/archive` on the bundled codex app-server).

| Step | Result |
| --- | --- |
| 1. Identity, layout, relaunch | PASS |
| 2. Claude run, board states | PASS |
| 3. Codex continues in the same folder | PASS (ChatGPT sidebar left for Chad, see below) |
| 4. Forced prompts, double-click Allow | PASS (see note on where the single response was counted) |
| 5. Kill codex app-server mid-turn | PASS (stderr-tail path covered by unit tests only; codex wrote no stderr before SIGKILL) |
| 6. Test, typecheck, live suites | PASS |

## Step 1: goal identity, layout, quit and relaunch

Created "Orbit smoke" with the Rocket icon and Emerald color, plus a second goal "Orbit second". Moved "Orbit second" left through the tab context menu (so order differs from creation order), selected "Orbit smoke", switched to the Left layout, quit, relaunched.

Before quit and after relaunch were byte-identical:

```
{"goals":[{"title":"Orbit second","icon":"target","color":"fg-data-blue","tabPosition":0,"tabOpen":true},
          {"title":"Orbit smoke","icon":"rocket","color":"fg-data-emerald","tabPosition":1,"tabOpen":true}],
 "layout":"left","selected":"75f986ad-5ca7-4a68-a4b6-76cb88d017a0" (Orbit smoke),
 "tabsOnScreen":["Board","Orbit second","Orbit smoke"],"selectedTabOnScreen":"Orbit smoke","railVisible":true}
```

![before quit](acceptance-shots/01-before-quit-left-layout.png)
![after relaunch](acceptance-shots/01-after-relaunch.png)

Observation: a screenshot taken the instant the goal view appears after relaunch shows the rail's grey selection indicator on "Orbit second" for a moment before it animates onto "Orbit smoke" (`aria-selected` is correct throughout). The script waits 1.5 s before its screenshot.

## Step 2: Claude run, Working, Ready to review, Ready

Started from the composer on Opus 5.5: "Write notes.md with three bullet ideas for Orbit's name", then watched from the Board.

- Board showed "Orbit smoke" in Working while the run ran (goal status `working`).
- Run settled `idle`, `hasOutput=true`, no error. Goal status `ready_to_review`, card in the Ready to review column.
- Opening the card moved the goal to `ready`.
- `projects/orbit-smoke/notes.md` has 3 bullet lines.
- Event types: `message, run.started, turn.started, tool.started x4, message, turn.completed`.

![working](acceptance-shots/02-board-working.png)
![ready to review](acceptance-shots/02-board-ready-to-review.png)
![opened, ready](acceptance-shots/02-goal-opened-ready.png)

## Step 3: continue with Codex in the same folder

"New run", picked GPT-6.2 Sol, sent "Read notes.md and add a fourth bullet".

- Run settled `idle`, model `gpt-6.2-sol`, thread `01a21400-fd79-7d12-81d4-7e9277ebef26`, folder identical to the Claude run's (`.../projects/orbit-smoke`).
- `notes.md` now has 4 bullet lines.
- `thread/list` on the bundled codex app-server with `cwd` = the goal folder returned exactly that thread id.

![codex continued](acceptance-shots/03-codex-continued.png)

ChatGPT's Codex sidebar cannot be checked from this environment. For Chad: start a Codex run in Orbit on a real goal and glance at the ChatGPT Codex sidebar for the thread (the acceptance threads are already archived).

## Step 4: forced prompts, double-click Allow

Relaunched with `ORBIT_FORCE_PROMPTS=1`. `ORBIT_CLAUDE_BIN` and `ORBIT_CODEX_BIN` pointed at small wrappers (`tee -a <log> | <real binary> "$@"`) so every line Orbit wrote to each CLI's stdin was logged.

Claude, file write ("Create a file named approved.txt containing the single word yes"):

- Goal moved to Needs you. The card showed `Write` and the full path `.../projects/orbit-smoke/approved.txt`.
- Double-clicked Allow. One pending row, state `answered`.
- Claude stdin log: exactly one `control_response` for request `f1f2be6f-...`: `{"subtype":"success","response":{"behavior":"allow","updatedInput":{"file_path":".../approved.txt","content":"yes"}}}`.
- Run settled `idle`; `approved.txt` contains `yes`.
- Orbit event log: `message, run.started, turn.started, tool.started, request.opened, request.closed, message, turn.completed`.

Codex, shell command ("Run this exact shell command and nothing else: echo orbit > shell.txt"):

- Goal moved to Needs you. Card: "Run a command", `/bin/zsh -lc 'echo orbit > shell.txt'`, the goal folder.
- Double-clicked Allow. One pending row (rpc id `0`), state `answered`.
- Codex stdin log: exactly one JSON-RPC response for id 0: `{"jsonrpc":"2.0","id":0,"result":{"decision":"accept"}}`.
- Run settled `idle`; `shell.txt` contains `orbit`.
- Orbit event log: `message, run.started, turn.started, message, tool.started, request.opened, request.closed, message, turn.completed`.

![claude needs you](acceptance-shots/04-claude-needs-you.png)
![claude allowed](acceptance-shots/04-claude-allowed.png)
![codex needs you](acceptance-shots/04-codex-needs-you.png)
![codex allowed](acceptance-shots/04-codex-allowed.png)

Notes:

- Orbit's own event log (the `events` table) records `request.opened` and `request.closed`, not the outbound `control_response`. The "exactly one control_response" check was therefore made on the CLI's stdin (the wire), plus the single `answered` pending row. If the plan intends the response itself to appear in Orbit's event log, that is a gap.
- Bug (fixed in eba280d: the grant now renders verbatim outside the button, as "For this session: <rule>"): the "Allow for session" button title-cases its label, so the grant reads `Allow For Session: Edit(//Private/Var/Folders/.../Orbit-Smoke/Approved.Txt)`. The path shown is not the path being granted (macOS paths are case-insensitive by default, but the label still misstates the exact scope). The Codex button reads "Allow This Command For Session". Visible in `04-claude-needs-you.png`.

## Step 5: kill the codex app-server child mid-turn

Normal launch. Codex run "Run the shell command `sleep 45` and then reply with the word done." Once `tool.started` was recorded, the script found the app's own child by parent pid (Electron main pid 54518, child 54525 `.../codex app-server --enable default_mode_request_user_input`) and sent it SIGKILL. Chad's ChatGPT app-server (a different pid with different args) was not touched.

- Run status `failed`, error `codex app-server exited (signal SIGKILL)`, shown in red in the run log.
- Goal status `ready` (not `done`); board summary "Run the shell command `sleep 45` and the failed".

![codex killed](acceptance-shots/05-codex-killed.png)

Note: the error carries no "Last stderr" section because the child wrote nothing to stderr before the kill; the adapter only appends the tail when it is non-empty. The stderr-tail path itself is covered by unit tests in Task 6, not by this live check. The `zsh -lc 'sleep 45'` grandchild is orphaned by the kill and exits on its own when the sleep ends.

## Step 6: suites

`pnpm test && pnpm typecheck && ORBIT_LIVE=1 pnpm test:live` exited 0. The unit count below was refreshed after the final review fix wave (the live suites were not rerun in that wave).

```
 Test Files  17 passed (17)
      Tests  217 passed (217)

> tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json   (no errors)

live codex events: run.started, turn.started, message, turn.completed
 ✓ tests/live/codex.live.test.ts (1 test) 5294ms
 ✓ tests/live/claude.live.test.ts (5 tests) 44217ms
   ✓ acceptForSession on Bash covers the same command only
   ✓ acceptForSession on Write covers the same path only
   ✓ holds two turns in one process and writes the transcript
   ✓ interrupt stops the turn, drops its late events, and the next message runs
   ✓ AskUserQuestion reaches Orbit as a question under the auto profile
 Test Files  2 passed (2)
      Tests  6 passed (6)
```

## Other observations (not blocking)

- Goal summaries cut the run title at a fixed length mid-word before the status phrase: "Write notes.md with three bullet ideas f running", "Create a file named approved.txt contain needs you". (Fixed in e9cd941: titles now cut at a word boundary with an ellipsis.)
- After a failed run the goal sits in Ready; only the summary says "failed".
- Design-system buttons title-case all labels ("Mark Done", "Start With Claude", "New Goal"); harmless except for the session-grant path above.

## Rerun after the merge gate (2026-11-25)

After the final-review fix wave, /simplify and /code-review, `pnpm build && pnpm acceptance` was rerun on a fresh temp ORBIT_HOME: Steps 1 to 5 PASS (Step 2: the board card reached Ready to review within 5s of the status change; Step 4: Codex row `c1:0` matched exactly one response with wire id 0). `pnpm test` 262/262, typecheck, build and smoke pass; live suites 6/6 pass. Screenshots in acceptance-shots/ are from this run. The three Codex threads it created were archived.
