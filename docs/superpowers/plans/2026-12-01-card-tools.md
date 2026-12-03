# Card tools (pin, group): plan

Spec: `docs/superpowers/specs/2026-12-01-card-tools-design.md`. Contract already on the branch: `src/shared/types.ts` (`BoardGroup`, `BoardLayout`, `OrbitBridge.board`, `OutsideRow.cardKey`, change event `{ kind: 'board' }`) and `src/shared/board.ts` (card key helpers, `GROUP_LABEL_MAX`).

Two parallel tracks, disjoint files.

## Track A: store, IPC, rows (main + preload)

1. `src/main/store/schema.sql`: `board_groups(id TEXT PK, label TEXT NOT NULL, created_at INTEGER NOT NULL, dissolved_at INTEGER)`, `board_cards(card_key TEXT PK, group_id TEXT REFERENCES board_groups(id), pinned_at INTEGER)`.
2. `src/main/store/board.ts`: `boardLayout`, `makeGroup`, `joinGroup`, `leaveGroup`, `renameGroup`, `ungroup`, `setPinned`, `rekeyCard`. Each write is one transaction. A group under two stored members dissolves (soft: `dissolved_at`, memberships cleared). Moving a card out of a group applies the same rule to the old group.
3. `src/main/ipc.ts` + `src/preload/index.ts`: `orbit:board:*`, validating keys (`isSessionCardKey`, `isPinnableKey`) and labels (trimmed, 1 to `GROUP_LABEL_MAX`), broadcasting `{ kind: 'board' }`.
4. `src/main/outside/file.ts`: `cardKey` on `outsideRows` and `looseRunRows` via `sessionCardKey`.
5. Where a run's native ref is first set (`src/main/store/runs.ts`), rekey `run:<id>` to its ref key in the same write.
6. Confirm rows past 30 days of quiet still reach the renderer (a pinned one must stay); extend the listing only if main filters them out.
7. Tests in `tests/main`.

## Track B: placement and board UI (shared + renderer)

1. `src/shared/outside.ts`: `sessionPlacement(row, now, keep?)` and `sessionFamilies(rows, now, keep?)`: a kept (pinned) row past 30 days sits in Previous instead of leaving.
2. `src/shared/board.ts`: `arrangeBoard` (pure): goal, session and group cards with their placement, pinned flag and sort time; a group lifts to its most pressing member and names the member waiting on Chad.
3. Renderer: pin icon on goal, session and group cards; `GroupCard`; drag a session card onto a session card or group card, drag a member onto column space to leave; inline label on a new group; rename; ungroup; pinned first in each column; host filter on members.
4. `useOrbit` loads `board.layout()` and reloads on `{ kind: 'board' }`; `App.tsx` wires it; preview fixtures implement `board` in memory with a seeded group and a pinned card.
5. Tests in `tests/shared` and `tests/renderer`.

## Then

Integration typecheck and full test run, screenshot of the preview board, /simplify, /codex-review, /code-review, local `--no-ff` merge to main.
