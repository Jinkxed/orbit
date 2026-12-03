# Child sessions plan

Spec: `docs/superpowers/specs/2026-11-30-child-sessions-design.md`. No Linear tickets: Orbit is a personal repo with no tracker.

Each step is test first (failing test, then code), in this order since each consumes the last.

1. **Sources** (`src/main/outside/sources/{types,claude,codex}.ts`). `OutsideSession.parentRef`, `AppState.parentRef`. Claude: `readDesktopFile` keeps `spawnedFrom.sessionId`; `readDesktopMetadata` resolves it to the parent's `cliSessionId` once all files are read; `listClaudeSessions` copies it. Codex: `parentRef: t.parentThreadId`. Tests: `tests/main/outside/sources/claude.test.ts` (a child names its parent's CLI id; an unknown parent desktop id reads null), `codex.test.ts` (parentThreadId carried).
2. **Store** (`src/main/store/{db,external}.ts`, `schema.sql`). `parent_ref` column; upsert writes `coalesce(?, parent_ref)`; `setAppStates` writes it the same way and counts it as a change. Test: `tests/main/store/external.test.ts`.
3. **Row** (`src/shared/types.ts`, `src/main/outside/file.ts`). `OutsideRow.parentId` resolved among tracked rows of the same provider. Test: `tests/main/outside/file.test.ts` (tracked parent resolves, dismissed parent reads null).
4. **Families** (`src/shared/outside.ts`). `sessionFamilies(rows, now)`. Tests in `tests/shared/outside.test.ts`: child folds under parent; grandchild under top ancestor; child of an unplaced or missing parent is its own card; blocked child lifts parent to Needs you and names it (even when parent is done); working child lifts to Working; quiet child dropped; cycle safe; family sorts by newest member.
5. **Board and card** (`src/renderer/board/{Board.tsx,SessionCard.tsx,Board.module.css}`). Board builds session cards from `sessionFamilies`; card shows "Waiting on you in …" and the children toggle and list. Tests in `tests/renderer/Board.test.tsx`: child has no card of its own; toggle expands to the child rows; opening a child calls `onOpenOutside(child.id)`; Needs you holds the parent naming the child.
6. **Fixtures** (`src/renderer/fixtures/goals.fixture.ts`): a parent with three children (working, needs you, done) so the preview shows both states.
7. Typecheck, full suite, fixture screenshots collapsed and expanded, merge gate, merge, build, smoke, restart.
