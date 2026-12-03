# Orbit plan 2: rulings made during the build

Every decision taken on Chad's behalf while executing plan 2, in order. Extracted from the build ledger before it was deleted.

- Ruling: Task 2 Step 6 does not block; Tasks 3+ proceed while Chad picks the backend - plan says so - none.
- Ruling: connector lookups always run on the Claude backend (Orbit-enforced read-only allowlist + dontAsk), whatever backend wins the bake-off; Codex housekeeping gets no connectors - Codex read-only depends on connector self-labeling - cost: lookup latency/limits on Claude.
- Ruling: plan constraints updated: Claude housekeeping adds --permission-mode dontAsk and a per-server read-only allowlist.
- Ruling: lookup connectors limited to an explicit server set (Slack, Linear, Gmail, Granola, Google Drive/Workspace) with curated read tool names plus a write-verb deny list; no built-in tools; settings sources pinned so no allow rules or hooks load; codex never gets connectors and run('lookup') on codex routes to claude.
- Ruling: plan Task 1 signature updated in practice: run(task, input), no folder (housekeeping always runs in an empty temp dir).
- Ruling: keep UNIQUE(artifact_id, sha256) and upsert on conflict (bump run_id, recorded_at, size) so the latest-recorded hash is current; recordVersions returns new or bumped versions - minimal schema change - cost: version history loses the earlier recording time of a repeated hash.
- Ruling: home walk async, extended skip list (dist, build, .venv, venv, __pycache__, .next, .cache, target, coverage, .turbo), cap 5000 files with {paths, truncated} returned so Task 4 surfaces truncation - Chad rule 2.8: limits surface, never silent.
- Ruling: filesChangedInRun(run, events, homeFolder) signature accepted for Task 4.
- Ruling: confirming a candidate (edited or not) makes made_by 'chad' - design 6 says confirmed ones are "Chad's decision" - Task 6 relies on it.
- Ruling: artifacts are recorded on every turn end (completed, failed, interrupted), not only completed - a failed turn can still have written files a handoff must see.
- Ruling: reconcileAfterRestart also queues the artifacts job for runs it interrupts (files written before the quit matter) - async scans, cheap.
- Ruling: when a newer turn of the same run is queued, pending update/decision jobs for older turns of that run are dropped (artifacts jobs are kept) - avoids stale backlog.
- Ruling: Task 5 adds a small housekeeping model control (Haiku / Terra / Off) writing setting housekeeping.backend, so Chad's bake-off pick is applied in-app - the plan had no way to set it - small.
- Ruling: run header shows the plain truncated title when no generated title exists (with no Generated tag) - more informative than provider+model only.
- Ruling: "Your decision" tag uses an outline style, no fill - Chad's no-fills rule.
- Ruling: the send carries exactly what the preview showed: decision ids, question ids and file versions; anything recorded after the preview opened is not sent (and the preview can be refreshed) - brief: "show me what will cross providers".
- Ruling: in the run log a handoff run's first user message shows the instruction plus a collapsed "Context from Orbit (n items)" disclosure, not the full packet text inline.
- Ruling: Task 8 acceptance sets housekeeping.backend = codex (Terra) inside its temp ORBIT_HOME since Chad has not picked yet; his real setting is untouched - cost: rerun step 6 on his pick if it differs.
- Ruling: plan line "status summary uses generated_title" reversed - summary uses the plain title; generated titles only appear with the Generated tag (run header, card update line).
- Ruling: evidence URLs allowlisted per connector family (slack.com, *.slack.com, linear.app, mail.google.com, docs/drive.google.com, *.google.com, granola.ai, *.granola.ai); lookup-derived candidates carry source 'lookup', show "Found by connector lookup" in decisions and the preview, and are excluded from the handoff by default (Chad can include them).
- /simplify (4 angles) on main...ad552fb. Ruling: skip preview-snapshot redesign (altitude 1/2) - tested+reviewed security path, late redesign risk. Ruling: keep bakeoff harness - Chad has not picked yet. Ruling: keep update and decision as separate housekeeping tasks - bake-off validated them separately. Ruling: keep adapter/housekeeper defense layers; consolidate duplicated copies only. Ruling: file change detection = size+mtimeMs+ino stored on artifact_versions, compared by stat on read, rehash only on mismatch; drop in-memory hashCache and renderer filesStale.

## Security findings and how they were closed

- Security review (automated, 9e462bc): (1) HIGH allowlist infers read-only from name substrings; use MCP readOnlyHint annotations + explicit write-verb disallow list; (2) MEDIUM inherited settings can loosen permissions; pin --setting-sources and disallow WebFetch/WebSearch/Read/Glob/Grep/Task for lookups, no tools for non-lookup tasks; (3) MEDIUM codex non-lookup threads keep shell/file/web tools; disable all built-in tools. Accepted -> Task 1 fix round 1.
- Task 1: complete (commits 342c5f2..fa69a8a, review clean after 2 fix rounds + security review)
- /simplify (4 angles) on main...ad552fb. Ruling: skip preview-snapshot redesign (altitude 1/2) - tested+reviewed security path, late redesign risk. Ruling: keep bakeoff harness - Chad has not picked yet. Ruling: keep update and decision as separate housekeeping tasks - bake-off validated them separately. Ruling: keep adapter/housekeeper defense layers; consolidate duplicated copies only. Ruling: file change detection = size+mtimeMs+ino stored on artifact_versions, compared by stat on read, rehash only on mismatch; drop in-memory hashCache and renderer filesStale.

## Deferred minor findings

- Task 1: fix round 2/5 (3 addressed; commits e365f78..fa69a8a). Minor (deferred): parseMcpList knows only 4 status glyphs; codex hooks flag has no execution probe.
- Task 2: fix round 1/5 (addressed; commits 21eef64..7ec4d86). Minor (deferred): tally counts non-A/B/tie picks as NaN; payload.run path unvalidated (local tool); failed cells show duration.
- Task 3: fix round 1/5 (6 addressed; commits c4105d6..d2339cb). Minor (deferred): oversize check before read; redundant .git test; tool paths outside roots checked on whole path.
- Task 4: fix round 1/5 (8 addressed; commits 8db9802..cebfafd). Minor (deferred): double turnEnded when interrupt emits turn.completed or late run.failed on idle run (duplicate artifact scan); GROUP BY tie on started_at arbitrary; latestTurn map never pruned.
- Task 5: fix round 1/5 (4 addressed; commits 4caa89a..6c6c31f). Minor (deferred): settings menu does not move focus on open / no focus trap; empty legacy run title renders blank line; hidden tab-strip scrollbar.
- Task 6: fix round 1/5 (addressed; commits f5e7f9d..68c507a); bypass attempts (U+2028/2029, NEL, zero-width, header mimic, surrogate at cap) found nothing. Minor (deferred): bidi controls not stripped; lookalike brackets; no Unicode-separator tests.
- Task 7: fix round 1 b64cf3a (decisions pinned as {id,text,madeBy} - accepted, detects edits). Minor (deferred): no refresh in dialog after rejected send.
- Task 7: fix round 1/5 (4 addressed; commits a40e6d4..b64cf3a). Minor (deferred): no in-dialog refresh after rejected send; renderPacket test-only; stale wording in a mocked test string.
- Final fix re-review: all ADDRESSED, Ready to merge. Minor carried into simplify wave: narrow *.google.com evidence hosts to docs/drive/mail/calendar.google.com; add ino/ctimeMs to hash cache key. Deferred: redundant launch rescan on heartbeat-bumped runs; hashCache no eviction; artifact scans not gated at quit; live probe test can false-fail if model echoes path.
