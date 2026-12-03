# Orbit compare (plan 3): acceptance results

Run on 2026-11-26 against the built app (`pnpm build`) on branch `build/compare`, driven by `scripts/acceptance.ts` (`pnpm acceptance 9 10 11`) through Playwright's Electron support, on a fresh temp `ORBIT_HOME` (`/private/var/folders/.../T/orbit-accept-uKj0Dc`). `~/Documents/orbit` was never touched. Every comparison run used Codex GPT-6.1 Terra (`gpt-6.1-terra`), picked in each preview.

**Source provider deviation.** The brief names a Claude Haiku answered run. The Claude CLI on this machine cannot sign in: `claude -p` fails with "this login reached its time limit and cannot be renewed", and Orbit reported the first attempt's run as "claude is not logged in". So the passing run used `ORBIT_ACCEPT_SOURCE=codex`: the answered run (and so the adopt run, which goes to the source provider) ran on Codex Terra. Every plan 3 mechanism was exercised. What was not exercised: a Claude answered run, the default second opinion going Claude to Codex, and an adopt run on Claude. After `claude auth login`, `pnpm build && pnpm acceptance 9 10 11` runs the Claude Haiku variant (the default).

| Step | Result |
| --- | --- |
| 9. Answered run with a sentinel, second opinion and review of the same answer through the UI | PASS (Codex source, see above) |
| 10. First messages: sentinel only in the review; opinion folder never had the first answer.md; both in the Comparisons panel | PASS |
| 11. File review of answer.md, hand edit, adopt one finding: message names the reviewed hash, snapshot and "Changed since review" | PASS (one product fix, see below) |
| Suites: test (556), typecheck | PASS |

## Step 9: answered run, second opinion, review

Created goal "Compare" and started a Codex Terra run: create `answer.md` with three numbered commit message tips, reply with one sentence, and end with "the uppercase words ZEBRA and QUILL joined by a single hyphen". The prompt names the halves apart, so only the reply holds the joined sentinel `ZEBRA-QUILL`, and the opinion's copy of the question cannot carry it.

- Run `d731b83f` settled `idle`. Final answer: "[answer.md](answer.md) contains three tips for writing a clear Git commit message: summarize the change, use the imperative mood, and explain the reason when needed. ZEBRA-QUILL". `answer.md` was recorded as a version of the run.
- Run log, "Second Opinion": the preview opened with the default agent Opus 5.5 (the other provider), GPT-6.1 Terra picked, "Get Second Opinion" sent. The send path's `crypto.subtle` and `crypto.randomUUID` worked in the live renderer; no fix was needed.
- The opinion folder at start was `/` and `/sources` only (sources empty: the one file was written by the answered run, so it is withheld).
- Run log, "Review": same picker, "Request Review" sent.
- Both comparison rows exist (`second_opinion`, `review`, target `answer`), each in `<ORBIT_HOME>/comparisons/<runId>`. Both runs settled `idle` on `codex` / `gpt-6.1-terra` (threads `01a218e4-32fa-...`, `01a218e4-3452-...`).

![opinion sent](acceptance-shots/plan3-09-opinion-sent.png)

## Step 10: what each comparison saw

- Second opinion first user message: "Question:" plus the original prompt, "Answer the question independently. Source files are in ./sources/.", and the `<orbit_context>` fence with only the goal line. `ZEBRA-QUILL` is absent.
- Review first user message: the requirement, the fence, and `<reviewed_answer>` holding the exact final answer, including `ZEBRA-QUILL`, then the numbered Findings instruction.
- Opinion folder: at start `["/", "/sources"]`; afterwards `["/", "/answer.md", "/sources"]`. The `answer.md` there is the opinion's own answer to the same question (sha256 `bd1f777c...`), not the first answer's (`902b2c06...`), and `sources/` never held it.
- Comparisons panel: two blocks, "Review of Create the file answer.md containing a..." and "Second opinion on ...". The second opinion's answer shows in its right column; the review shows one finding checkbox.

![comparisons](acceptance-shots/plan3-10-comparisons.png)

The screenshot shows the review block; the second opinion block sits below it in the scroll area (its text was read from the panel by the script).

## Step 11: file review, hand edit, adopt

- Files list, "Review answer.md": preview, GPT-6.1 Terra, sent. Comparison row: `target_kind = file`, `target_sha256 = 902b2c0622fd52ec...` (the pre-edit hash). The snapshot at `<ORBIT_HOME>/snapshots/902b2c06.../answer.md` and the copy at `comparisons/<runId>/reviewed/answer.md` both hash to it. The reviewer's message points at `./reviewed/answer.md (SHA-256 902b2c0622fd)`.
- The review settled `idle` with two numbered findings (two checkboxes).
- Appended a line to `answer.md` by hand (new sha256 `f2f4cc5d...`) and reloaded the goal view: the file review's Original column shows `902b2c0622fd`, "Changed since review", and the snapshot text; the Files row shows "Changed since" with Review disabled.
- Checked the first finding, "Adopt Selected". The adopt run (`2357ec6c`, codex, in the goal's folder) settled `idle`. Its `comparisons` row has `kind = adopt`, `source_run_id` = the review run, `target_sha256 = 902b2c06...`. Its first message begins "Apply these review findings to .../answer.md. The reviewed version has SHA-256 902b2c0622fd52ec323473216fd89ee1f8f0ce3c75847a4792218eaade4ebde4; a read-only copy of it is at .../snapshots/902b2c06.../answer.md. The file may have changed since the review." then the one selected finding.
- After the adopt, the panel still shows the reviewed snapshot text byte for byte and "Adopted as a new step / Apply review findings to answer.md".
- The adopt run restored `answer.md` to the reviewed bytes (sha256 back to `902b2c06...`), dropping the hand-added line. With the file equal to the reviewed version again, "Changed since review" correctly no longer shows. The script asserts the tag follows the file (shown exactly when the file differs from the reviewed hash), so this passes; see finding 2.

![changed](acceptance-shots/plan3-11-changed.png)
![adopted](acceptance-shots/plan3-11-adopted.png)

## Fixed during acceptance

**"Changed since review" missed a hand edit.** The panel compared only the current recorded version's hash with the reviewed hash. A file edited outside a run keeps its recorded version (flagged `changedSince`), so the tag stayed hidden although the file differed. `src/renderer/goal/Comparisons.tsx` now also shows the tag when the current version is `changedSince`. Test: `a file edited by hand since the review shows the changed tag before any new version is recorded` in `tests/renderer/Comparisons.test.tsx` (failed before the fix, passes after). Live, step 11 shows the tag after the hand edit.

## Findings for Chad (not changed)

1. **Claude-source run not done.** The Claude CLI login expired on this machine. Re-login, then `pnpm build && pnpm acceptance 9 10 11`.
2. **Adopt can undo later edits.** In both live runs the adopt agent rewrote `answer.md` to the reviewed snapshot, dropping a line added after the review, although the message says "The file may have changed since the review." Both times the adopted finding said the file already met the requirement. Whether the adopt message should tell the agent to keep later edits is a product call.
3. **Answer reviews cannot see the answer's files.** A review of an answer runs in an empty comparison folder, as specified. When the answer is "I created answer.md", the reviewer reports answer.md as missing (both live runs). The finding is accurate to what it was given but noisy for file-writing answers. Options: a file review for those, or copying the answered run's files into an answer review.
4. **Comparison column status after finish.** A finished comparison run's column head reads "Waiting for you" (the run log's state for unseen output), which reads oddly for a completed review.

## Threads archived

All Codex threads this acceptance created were archived (`thread/archive` on the bundled codex app-server):

- Passing run (`orbit-accept-uKj0Dc`): `01a218e4-0eae-7f71-a42c-1ee4c921c50b`, `01a218e4-32fa-75f0-9715-ab1b121da122`, `01a218e4-3452-7db0-a71d-9a34710c8ad6`, `01a218e4-88c7-7e63-a67c-25134006580b`, `01a218e4-af88-7460-926f-a3caba8b8245`.
- Earlier Codex-source run (`orbit-accept-u43P0W`, step 10 and 11 checks since corrected): `01a218e2-7fb8-78b2-bde7-0afad2a816c3`, `01a218e2-c776-7ff0-94d6-4109f114fa34`, `01a218e2-c885-7511-983b-32eca7f3f15b`, `01a218e3-2023-7f81-b6a3-9fc5bede7672`, `01a218e3-43ff-7c42-a1a9-3a9fcf7225de`.
- First attempt (`orbit-accept-1U6nji`, Claude source): the Claude run failed at sign-in; no Codex threads were created.

## Claude rerun (2026-11-30)

After the Claude CLI login was renewed, `pnpm build && pnpm acceptance 9 10 11 12 13 14 15 16` ran with the default Claude source (answered and adopt runs on claude-haiku-5-5, comparisons on gpt-6.1-terra). All eight steps PASS; every Codex thread created was archived.

The first Claude attempt found three problems, fixed before the rerun:
- Step 11: a second opinion that ran in a fresh folder recorded its own `answer.md`, so the goal's Files list showed two "Review answer.md" buttons. Files from comparison runs now carry a "From second opinion" or "From review" tag and offer no Review, like the runs themselves.
- Steps 12 and 13: the script imports the Claude history reader directly, whose extensionless imports plain Node could not resolve. The script now runs with `scripts/ts-resolve.mjs`, as the bakeoff scripts do.
- Steps 15 and 16: launches for steps 9 to 14 ran the outside-session watcher unscoped, which listed the machine's real sessions into the test home; the privacy gate stopped both steps before any screenshot, and that temp home was deleted. Acceptance launches now set the test-only `ORBIT_OUTSIDE_WATCH=0` unless a step scopes the listing.
