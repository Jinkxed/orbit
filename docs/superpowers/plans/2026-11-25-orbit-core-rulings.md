# Orbit plan 1: rulings made during the build

Every decision taken on Chad's behalf while executing plan 1, in order, with what it costs if wrong. Extracted from the build ledger before it was deleted.

- Ruling: skip T1 Step 1 git init; repo exists - done in setup - none.
- Ruling: T4 defines RunStatus and Provider in shared/types.ts directly (not status.ts); T5 does not move them - avoids churn - trivial.
- Ruling: T3 listGoals returns status 'done' if doneAt else 'ready', summary ''; T5 supervisor/goals listing computes real status via deriveGoalStatus - keeps T3 independent - small rework if wrong.
- Ruling: T2 schema adds runs.has_output INTEGER DEFAULT 0 and runs.title TEXT - Run interface needs them - trivial.
- Ruling: running run with null lastEventAt never goes stale - Task 5 supervisor feeds lastEventAt ?? startedAt into StatusInput - spec says silent sessions show Last seen working - cheap if wrong.
- Ruling: failed run with unseen output shows "ready" and hides failure - Task 5 changes status.ts so a failed run phrases "<title> failed" regardless of output, with a test - Review Focus 2 says dead runs must never look finished - one-line revert if wrong.
- Ruling: add { type: 'turn.started' } to NormalizedEvent now; adapters in Tasks 6/7 must emit it - cheap now, costly later - small contract change if wrong.
- Ruling: resume() contract is idempotent: adapter must no-op when it already holds a live session for runId; supervisor keeps calling resume for interrupted - the adapter knows liveness - documented in types.ts.
- Ruling: Minors 5 (send rejection -> failed), 6 (running after successful start), 8 (N+1 in listGoals) enter this fix round - Chad's standing rule fixes N+1 by default; 5/6 are one-liners on Review Focus 2.
- Ruling: Codex adapter initializes with the experimentalApi capability so item/tool/requestUserInput questions reach Orbit - questions are the main Needs you driver under auto mode (Chad's choice) - verify with a live fixture; revert to null capabilities if it destabilizes turns.
- Ruling: Minor 4 (dispose fails every live run on clean quit) joins this round - Task 9 wires quit and would hit it - one-liner.
- Ruling: keep --enable default_mode_request_user_input (Codex under-development flag) on Orbit's own app-server only - experimentalApi alone produced no question requests (live evidence); plan mode would stop execution - surface to Chad in final report; revert = drop two args.
- Ruling: Minor 2 (interrupt commits state before ack; on timeout supervisor skips expire/interrupted and UI hangs) and Minor 4 (start twice leaks child) join this round - both hit Task 8/9 UI directly - small.
- Ruling: Review Focus 3 wording for Claude: a message sent mid-turn is folded by the CLI into the running turn (one result), not queued after it; requirement that matters is no second process. Task 9 tests must assert that, not "delivered after".
- Ruling: Task 8 wires RunSupervisor + both adapters into src/main/index.ts (create on app ready, dispose adapters on quit) - pending IPC needs a live supervisor and no task lists this wiring - small.
- Ruling: Minor 1 decision allow-list (Claude unknown decision falls through to allow) joins this round - security-relevant one-liner.
- Ruling: opening a goal and viewing its output must record output_seen_at (spec 10a) - implementer concern 3 - add runs:markSeen IPC, called when the goal view shows a run's final output.
- Ruling: composer continues the last run when the provider matches; the model picker shows the run's model and is locked while continuing; choosing a different model requires an explicit "New run" action - avoids silently starting a fresh conversation on a model change.
- Ruling: review item 5 (model change -> new run) handled by the earlier controller ruling: picker locked to the run's model while continuing; explicit "New run" to change model. Surface to Chad in final report.
- Ruling: single-live-run enforced in UI only; main runs:start stays unguarded because plan 3 adds parallel second-opinion/review runs - revisit in plan 3.
- Ruling: Task 10 acceptance runs the real built Electron app via Playwright's Electron API (page screenshots, not screen capture) with ORBIT_HOME set to a temp dir; live CLIs on the plan's models; Codex threads created are archived after Chad-visible check is recorded.
- Ruling: fold the two Task 10 doc fixes into the final-review fix wave instead of a separate round - doc-only, no code risk - trivial if wrong.
- Ruling: accept reviewer's disagreement with "do not fail runs on clean quit": keep no-fail on quit AND implement startup reconciliation (starting/running -> interrupted "Orbit was closed", expire their pendings) plus always-resume in continueRun - completes the half that was missing.
- Ruling: final fix wave includes all 4 Important, must-fix minors (doc fixes, codex interrupt best-effort, slug cap 60), should-fix (expire pending on adapter "no open request", re-read status after interrupt await), and cheap minors (word-boundary titles, markSeen only when visible+focused, navigation hardening, codex call timeouts, flag fallback, missing folder check). Fixture scrub deferred (no remote).
- Ruling: skip altitude #1 (normalized prompt), #7 (turn identity), #9 (typed deltas) - large redesigns, plan 2 - cost: later refactor.
- Ruling: skip removing adapter/rpc answer dedupe and Claude decision re-check - defense in depth added from review/security findings - cost: some redundancy.
- Ruling: skip removing Codex flag fallback - added at final review's request against ChatGPT auto-updates - cost: ~60 lines heuristic.
- Ruling: keep steps.action, Run.origin 'external', permissionProfile - planned hooks for plans 2/3 - cost: unused surface until then.

## Deferred minor findings

- Task 1: minor (deferred): CSP in src/renderer/index.html may block dev react-refresh preamble / HMR websocket (connect-src).
- Task 1: minor (deferred): tsconfig.web.json and node project both include src/preload/index.ts.
- Task 1: minor (deferred): smoke mode lacks did-fail-load / executeJavaScript catch, could hang instead of exit 1.
- Task 2: minor (deferred): smokeDb leaves temp dir and skips close on throw (index.ts:29-35).
- Task 2: minor (deferred): duplicate test matches /constraint/i, not the code; no FK-enforcement test; migrate has no schema version.
- Task 3: minor (deferred): no IPC input validation (non-string title, empty title, partial reorder list, any settings key).
- Task 3: minor (deferred): no slug length cap (ENAMETOOLONG surfaces raw).
- Task 3: minor (deferred): mutations on unknown id are silent and still broadcast; markDone overwrites original done_at.
- Task 3: minor (deferred): no test that IPC mutation channels broadcast.
- Task 4: minor (deferred): interrupted/idle runs with no output yield empty summary; orphan pending untested; expired/starting/stale-boundary tests missing; summary puts running before needs-you.
- Task 5: minor (deferred): answer reopen after provider close; surrogate-pair title slice; heartbeat not broadcast; finalSeen in memory only.
- Task 5: minor (deferred): start-failure expiry test cannot fail (no request opened first); duplicate import type lines in goals.ts.
- Task 5: minor (deferred): interrupt() sets interrupted after awaiting adapter, could overwrite a run.failed that lands mid-await; fail() from start/continue catch does not check interrupted.
- Task 6: minor (deferred): interrupt failure leaves bad state; double turn/start on two quick sends; stdout close with live process; effort only on first turn; fixture recorder not committed; untested paths (permissions response, respondError, redelivered id).
- Task 6: minor (deferred): stderrTail adapter-level (late stderr from killed child leaks into next); under-dev warning swallowed as heartbeat; dispose rejects in-flight calls; bindings generated without --experimental.
- Task 7: minor (deferred): crash between result and next init loses a written message without run.failed (fix via --replay-user-messages); interrupt during crash undocumented; resolveClaudeBin blocks main thread up to 10s on first start; failed initialize keeps child alive.
- Task 7: minor (deferred, security): Bash session rule not excluded for commands containing backslash (possible escape widening); path rule case-insensitive on case-sensitive volumes; read-only tools tool-wide by design; no WebFetch fixture.
- Task 8: minor (deferred): IPC answer layer untested directly; Claude card shows first target key only; carry jsdom-only concern to Task 9 browser check.
- Task 8: minor (deferred): codex buildResponse lacks decision guard (IPC validates; parity follow-up); not_found shows "Already answered"; network.enabled:false renders raw JSON; isValidAnswer accepts array answers.
- Task 9: minor (deferred): Button capitalizes app labels; Stop only interrupts newest run; setLayout ignores failed save; effort not validated against provider; summary repeats "needs you"; composer resets picked model when lastRun changes.
- Task 9: minor (deferred): markSeen rejection never retried; incremental events appended in cursor order across parallel runs; Continue allowed on idle last run while another run works (UI-only single-run rule).
- Task 10: minor (deferred): outbound control_responses not recorded in events table; stderr-tail not seen live (codex wrote none before SIGKILL); scripts/acceptance.ts window.orbit type errors in editor (not in typecheck project).
