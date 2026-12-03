# Orbit context (plan 2): acceptance results

Rerun on 2026-11-25 after the final-review fixes, against the built app (`pnpm build`) on branch `build/context`, driven by `scripts/acceptance.ts` (`pnpm acceptance`) through Playwright's Electron support. One run walked plan 1's steps 1 to 5 and plan 2's steps 6 to 8 on a single fresh temp `ORBIT_HOME` (`/private/var/folders/.../T/orbit-accept-qFVAnK`); `~/Documents/orbit` was never touched. Housekeeping was set to Terra (`housekeeping.backend = codex`) through the gear menu inside that temp home only; Chad's own backend choice is still open. Live runs used Claude Opus 5.5 (`claude-opus-5-5`) and Codex GPT-6.2 Sol (`gpt-6.2-sol`); housekeeping ran on `gpt-6.1-terra` in ephemeral threads. All four non-ephemeral Codex threads the run created were archived at the end (`thread/archive` on the bundled codex app-server).

| Step | Result |
| --- | --- |
| 1 to 5. Plan 1 acceptance, same run | PASS (script updated for plan 2's UI, see below) |
| 6. Generated title, decision candidate, confirm with edit | PASS |
| 7. Second goal writes other.md with Write, handoff to Codex, no cross-goal leakage | PASS |
| 8. File edited under an open preview, packet hash is the pre-edit hash | PASS (the open preview does not refresh; Send catches it, see notes) |
| Suites: test, typecheck, live | PASS |

## Steps 1 to 5 (plan 1, rerun)

All five PASS in the same run, with the same checks as plan 1 (`2026-11-25-orbit-core-acceptance.md`); the plan 1 screenshots in `acceptance-shots/` are refreshed from this run. Two script changes were needed because plan 2 changed the UI, not because plan 1 behavior regressed:

- The Top/Left layout toggle now lives in the gear (Settings) menu, so step 1 opens that menu before choosing a layout.
- A new run on the other provider is now a handoff: the composer button reads "Hand off to Codex" (or Claude) and opens the preview. Steps 3 and 4 go through the preview and press Send. Step 3's Codex run therefore started with a context packet; it still read `notes.md` and added the fourth bullet, and `thread/list` still returned its thread.

## Step 6: housekeeping on Terra, decision confirmed with edited text

Picked Terra in the gear menu (`housekeeping.backend` read back as `codex`). Created "Vendor RFP" and ran Claude Opus 5.5: write `answers.md` with two numbered answers, then end with "Decision: keep the 60 day renewal notice."

- Run settled `idle` in 13 s. `answers.md`: `1. Renewal notice: 60 days.` / `2. Pricing: fixed for year one.`
- Generated title (`runs.generated_title`): "Create answers file for renewal notice and pricing", shown with the Generated label in the run header. The goal's status summary keeps the plain title (final-review ruling).
- Generated update line (`runs.update_line`): "Created answers.md with the renewal notice and pricing answers, then verified it.", shown with the Generated label.
- Decision candidate, 10 s after the run settled: "Keep the renewal notice at 60 days and fix pricing for the first year." (`made_by = generated`, state `candidate`), shown with the Generated label and Confirm, Edit, Dismiss.
- Through the UI: Edit, replaced the text with "Keep the 60 day renewal notice for the Vendor RFP.", Confirm. Stored as `confirmed`, `made_by = chad`; the row now reads "Your decision".
- No housekeeping failures were logged by the main process.

![settings](acceptance-shots/plan2-06-settings-terra.png)
![generated](acceptance-shots/plan2-06-generated.png)
![confirmed](acceptance-shots/plan2-06-confirmed.png)

## Step 7: Other goal, handoff of Vendor RFP to Codex

Created "Other goal" and recorded its own decision through the UI: "Other goal: switch to a 30 day cancellation window." Goals cannot share a home folder, so the shared folder was exercised by an Other goal Claude run told to use the Write tool (not Bash) to write `other.md` into Vendor RFP's folder by absolute path.

- The run used the Write tool, and `vendor-rfp/other.md` is versioned as an artifact of Other goal (`window.orbit.artifacts.current(Other goal)` lists exactly that path). This closes the vacuous check of the previous run, where `other.md` was written with Bash and never versioned.
- Vendor RFP: New run, GPT-6.2 Sol, "Hand off to Codex". The preview showed only "Keep the 60 day renewal notice for the Vendor RFP." (Your decision) and `vendor-rfp/answers.md` at `7d4049fb55ba` (on-disk sha256 `7d4049fb55ba190a...`). Neither Other goal's decision, its distinctive substring "30 day cancellation", nor `other.md` appeared.
- Sent. The stored first user message is the instruction, then the `<orbit_context>` fence with the goal line, the one decision and `answers.md (7d4049fb55ba)`. The `handoffs` row's packet holds one decision (`654ce32f...`, Vendor RFP's, `source: null`) and one file; "30 day cancellation" is in neither the message nor the packet.
- Codex (thread `01a214b7-2ac4-77d3-a70b-e6e017059cfb`) replied in one line quoting the decision and `7d4049fb55ba`.

![preview](acceptance-shots/plan2-07-handoff-preview.png)
![sent](acceptance-shots/plan2-07-handoff-sent.png)

## Step 8: answers.md edited while the preview is open

Opened a handoff from the Codex run back to Claude (Opus 5.5). The preview showed `answers.md` at `7d4049fb55ba`. Pre-edit sha256: `7d4049fb55ba190ab57ac1228f735ed9e35011500afc171d0ca79c864b212822`. Appended a line on disk (new hash `21d58c6bc65c`).

- The open preview did not change (it is a snapshot taken when it opens).
- Send was rejected with exactly "A file changed since the preview. Review again." (the Electron remote-method prefix is gone), and no run was created (2 runs before and after).
- Cancel, then "Hand off to Claude" again: the reopened preview shows `answers.md` with "Changed since"; the short hash now renders in the design system's monospace font.
- Send succeeded: Claude run `45aa874a...` settled `idle`. Its packet's `answers.md` sha256 equals the pre-edit hash exactly, and the file line reads `- .../vendor-rfp/answers.md (7d4049fb55ba) (changed since recorded)`.

![after edit](acceptance-shots/plan2-08-preview-after-edit.png)
![rejected](acceptance-shots/plan2-08-send-rejected.png)
![reopened](acceptance-shots/plan2-08-preview-reopened.png)
![sent](acceptance-shots/plan2-08-sent.png)

## Codex threads archived

The four non-ephemeral Codex threads the run created, archived at the end (`<ORBIT_HOME>/archive.log`):

```
[accept] archived codex thread 01a214b5-d80d-7ff1-802f-bc69bedf5a0f
[accept] archived codex thread 01a214b6-4e88-7200-ab12-55dca865786b
[accept] archived codex thread 01a214b6-76c0-7413-b975-f07283944b56
[accept] archived codex thread 01a214b7-2ac4-77d3-a70b-e6e017059cfb
```

Housekeeping threads are ephemeral; nothing to archive.

## Suites

`pnpm test && pnpm typecheck && pnpm build && pnpm smoke` and `ORBIT_LIVE=1 pnpm test:live` all exited 0 (see the final fix report for output). Live suite: 9 tests, including the Codex housekeeping read probe.

## Rerun after /simplify

After the quality pass (11 commits, 17aabc9 to 3590759), `pnpm build && pnpm acceptance` ran against a fresh temp home (`orbit-accept-aBDEyn`) with Terra housekeeping: steps 1 to 8 all PASS. Housekeeping produced the generated title "Create renewal and pricing answers" and the candidate "Keep the renewal notice period at 60 days." 10s after the run settled. The handoff preview showed only Vendor RFP's decision and `answers.md@7d4049fb55ba`. Step 8's send was rejected with exactly "A file changed since the preview. Review again.", and the reopened preview showed "Changed since". The four Codex threads were archived. The screenshots above are from this run.

The first post-pass attempt failed steps 7 and 8. The script clicked the composer before the goal's runs had loaded, the composer remounted under the click, and step 8 had no Codex run to hand off from. `openTab` in `scripts/acceptance.ts` now waits until the goal's work log shows all its runs (23 to 53ms in the passing run). The suites (`pnpm test && pnpm typecheck && pnpm build && pnpm smoke`, `ORBIT_LIVE=1 pnpm test:live`) also passed after the pass.

## Findings for Chad (not fixed here)

- An open preview does not notice a file change; only Send catches it, and only after a reopen does "Changed since" show. Nothing drifted is ever sent.
- Files written by Bash outside the goal's home are still not versioned (documented in docs/feasibility.md, Known limits).
- In the preview, file paths are absolute (the goal's Files section shows them relative).
