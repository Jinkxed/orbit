# Orbit plan 3: rulings made during the build

Every decision taken on Chad's behalf while executing plan 3 (second opinion, review), extracted from the build ledger before it was deleted.

- | T1-T2 | finalAnswer, Comparison types, snapshot | consistent |
- | T1-T3 | saveComparison, comparisonByRequest, snapshotVersion | consistent |
- | T2-T3 | build*Packet, render*, parseFindings, FILE_* messages | consistent |
- | T3-T4 | bridge comparisons.*, CompareRequest | T4 omits requestId from onSend and generates it; consistent |
- | T3-T5 | comparisons.list, adopt | consistent |
- | T4-T5 | useOrbit detail, GoalView | both modify; sequential, fine |
- | T1 self | scan.ts "verify" | comparisons/snapshots live under orbitHome, outside goal homes (orbitHome/projects/<slug>); scan never enters them. Ruling: no scan change. |
- | T2 self | removal type | Ruling: removed = {decisionIds, versionIds}, same as handoff |
- | T3 self | supervisor firstMessage | Ruling: add StartOptions.firstMessage (full agent message) - startRun currently derives it from instruction+handoff |
- | T6 self | models | Haiku/Terra in catalog; ok |
- Ruling: snapshot self-heal (replace a tampered snapshot with bytes hashing to its address) is kept - the address is the hash, content never changes meaning - surface to Chad - cost: one rename if he wants strict never-overwrite.
- Ruling: saveComparison insert+select goes into a transaction - carried into Task 3 dispatch - trivial.
- Deferred minor (T1): finalAnswer parses payloads in JS (json_extract would be cheaper); test passes '' as source.
- Task 3: implemented f9a83e2 (base beba93f), DONE_WITH_CONCERNS. Rulings: adopt on an answer includes the fenced answer text (fresh session needs it) - accepted. Changed-since files start removed in the opinion preview (Task 4). Run gains stepAction (Task 5, via RUN_SELECT join). "./sources/" sentence dropped when folder==='answered' (Task 2 fix round).
- Task 3: complete (commits beba93f..e1394e5, review clean after fix round 1). Deferred minor: adopt step instruction basename unsanitized (title only); adopt same requestId different findings returns first run (by design).
- Task 4: implemented 2d6bdc1 (base e1394e5). Rulings: onSend takes full CompareRequest with dialog requestId (brief self-contradiction). Changed files stay out of an opinion (no include) - main rejects them. Comparison runs (second_opinion/review) do not offer Second opinion/Review buttons - Task 5. Title-cased labels come from the design system; matches the rest of the app.
- Task 5: implemented e72ba3e (base 2d6bdc1). Rulings: Comparison.targetPath added (needed to map a non-current reviewed version); selected finding tint = PendingCard's selected state, accepted; multiple adopts per review allowed (each submit new step) - surface to Chad.
- Task 5: complete (commits 2d6bdc1..e72ba3e, review clean). Seen-marking covers all runs incl. comparisons (GoalView effect, verified by controller). Deferred minors: no direct IPC handler test; 'Full review' disclosure extra (kept); 200KB cut may split a UTF-8 char; changed-since silent when file gone.
- Fix round (acceptance): f8fa6d9 adopt keeps later edits, answer reviews copy written files to files/, comparison column status. Ruling: skip separate SDD final review; /simplify then /code-review high on the whole branch serve as the final review (Chad's merge gate) - cost: one fewer review seat.
- /simplify (4 angles): fix wave dispatched with A-N. Ruling: skip StartOptions "prepared launch" unification, requestId-named folders, adopt row denormalization, RUN_SELECT join cost, GoalView useCallback - moderate redesign of tested paths or negligible gain - cost: some duplication in startRun.
- Ruling: second opinions on runs that used a shell, patch, MCP or subagent tool now run in a fresh folder (only copies of kept files) - the spec's withhold rule outranks repo access - cost: code-question opinions without repo context; surface to Chad.
- Deferred: review requirement matched by time not turn (needs turn id on versions); identical rewrite moves a version to the later run (pre-existing ON CONFLICT).
