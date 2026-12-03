# Orbit plan 5: rulings made during the build

Every decision taken on Chad's behalf while executing plan 5 (outside sessions), extracted from the build ledger before it was deleted.

- | T1-T2 | listClaudeSessions/listCodexSessions, external_sessions store | consistent |
- | T2-T3 | suggestion fields, watcher scan | consistent |
- | T3-T4 | file() creates external run; observation via readHistory | consistent |
- | T4 self | readHistory(nativeRef) (plan 4 dropped folder) | Ruling: use plan 4 signature |
- | T5 self | Claude login expired | Ruling: scrubbed transcript under a temp CLAUDE_PROJECTS_DIR for the Claude listing; live Codex thread for filing |
- | T1 self | Codex thread/list on Orbit's app-server lists Orbit's own threads too | exclusion by native refs (T2) handles it |
- Task 1: implemented 5a1463f. Rulings: suggest only interactive sessions - exclude archived Claude desktop sessions, scheduled-task sessions, sdk-py/automation entrypoints, and Codex threads with originator orbit; OutsideSession carries originator/entrypoint/archived; listing yields between files (T2). Accepted: default thread/list may let the app-server update its own index under ~/.codex (Codex writes it, Orbit does not).
- Task 2: implemented 772a26b. Rulings: generated suggestions only for sessions active in last 7 days, max 20 per scan, retried on later scans; watcher shares housekeeping concurrency limit; new rows that become archived/excluded are removed; Codex app-server now starts at launch for thread/list (read only) - accepted. Fix round sent incl. Task 1 follow-ups.
- Task 4: implemented 5dc1fd8. Rulings: continue when last turn completed/interrupted/failed and quiet 2 min (in_progress never driven); skip unchanged records; working outside session does not block New run (accepted); picker shows default model with session-model-unknown note; started_at from the session record. Fix round sent.
- Task 5: complete bf2fe69, steps 15-16 PASS live (Codex; Claude path unit-tested only). Ruling: continuing an outside session uses the session's own model when the record reveals it (Codex thread model, Claude transcript message model), default otherwise - queued with T4 follow-ups.
- Code-review fix b1ab515; re-gate 62e4705. Ruling: failed Codex takeover keeps its thread mapped (no stop), Claude child is stopped - a late Codex turn records into the failed run - 9005abd. Flaky Claude interrupt test given 20s/10s waitFor (load). Accepted: takeover failing at assertFolder leaves its user message (rare dedupe edge).
