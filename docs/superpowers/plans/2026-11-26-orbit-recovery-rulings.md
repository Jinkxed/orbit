# Orbit plan 4: rulings made during the build

Every decision taken on Chad's behalf while executing plan 4 (recovery, delivery uncertain, search), extracted from the build ledger before it was deleted.

- | T1-T2 | ProviderHistory, readHistory | consistent |
- | T2-T3 | delivery.uncertain / delivery.resolved events, recovered flag | consistent |
- | T4-T5 | search IPC, SearchHit | consistent |
- | T2 self | reconcileAfterRestart becomes async before IPC | Ruling: index.ts awaits it before registerIpc; UI shows after - acceptable delay bounded by 10s cap |
- | T6 self | Claude login expired | Ruling: acceptance uses ORBIT_ACCEPT_SOURCE=codex; Claude paths covered by fixtures - surface to Chad |
- | T1 self | lastUserMessage exists from plan 3 (runs.ts) | reuse it in T2 |
- Task 4: fix round 1 749aa4d (goal title keeps a reserved slot in the per-goal cap). Ruling: no separate re-review of this small round; the whole-branch /code-review covers it - cost: one fewer review seat. Task 4 complete.
- Task 1: implemented 3295cfd. Rulings: Claude reader falls back to last-prompt lines (up to 16 MB back) for a turn whose prompt is outside the 2 MB window; ProviderHistory.lastActivityAt added so delivery-uncertain requires no record activity after Orbit stored the message; completed turn with null final is not recovered (T2). Follow-up dispatched.
- Task 5: review Approved; small fix round (stale-response test, IME Enter, Cmd+K while a dialog is open). Deferred: hit not on page (truncated file list) dropped silently; fixture search drifts from real index.
- Task 1: follow-up de88df7. Ruling: Task 2 matches a last-prompt display text ending in an ellipsis by whitespace-normalized prefix - same session id makes a false match very unlikely - cost: a rare wrong recovery of a near-identical prompt.
- Task 1: complete (3295cfd, de88df7; review clean). Guard rails sent to Task 2: null final not recovered test; 10s cap wraps whole readHistory. Deferred: image-only Codex prompt '' not null; window start on boundary drops one line (harmless).
- Task 2: implemented 69203e3. Accepted: completed turn that ended before Orbit stored the message is not recovered; match full agent text via lastUserTurn; runs.recovery_checked_at column; window on COALESCE(ended_at,last_event_at); first sends never uncertain. listActiveRuns now unused outside tests - remove in simplify.
- Task 2: review Approved (opus). Fix round 1 sent: expire pending on recovery, hasLaterEvent ignores run.started/heartbeat, launch comment, whenReady catch, drop listActiveRuns. Accepted: second onTurnEnded on recovery of an earlier-interrupted run (housekeeping idempotent per uptoSeq).
- Task 3: review Approved; fix round: post-claim failure test, later user message closes uncertain, ref guard on resume command, uncertain block quotes text. Accepted: claim and message store not atomic (crash window).
- Ruling: plan 4 /simplify review runs as one read-only agent covering all four angles (parallel to acceptance), fixes applied after acceptance - same angles, fewer seats - cost: less independent coverage than four agents.
- Re-gate b8ff129 (handoff metadata kept on fresh resend; shared lastUserEvent; one history deadline). Accepted edge: fresh resend then close within seconds may offer Dismiss only. Copy 'Checking runs from last time' flashes each launch - surface.
