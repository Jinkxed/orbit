# Child sessions on the Board

Chad's ask: "subagent or child sessions like we just did and need to do for this feature should show up as child sessions in orb not full new cards in the Board view".

## Research (read only on every provider store)

### 1. Claude desktop side sessions record their parent

A session started by another desktop session with `start_session` has a `spawnedFrom` object in its desktop metadata file (`~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`, the file `readDesktopMetadata` in `src/main/outside/sources/claude.ts` already reads). Verified on the known child, "Orbit: collapsible Previous work column":

```json
{
  "sessionId": "local_fdc74381-8bbe-45c8-a086-5a9ff77f0c96",
  "cliSessionId": "0e7148a5-11a2-4e4e-9009-efa10232c0e1",
  "spawnedFrom": {
    "sessionId": "local_855ba152-dcf2-4443-b948-b71a11cd09ce",
    "taskId": "task_6c1ae09b",
    "title": "<the child's title>",
    "sideSession": true,
    "name": "<short name>"
  },
  "startChain": { "firstSessionId": "local_855ba152-dcf2-4443-b948-b71a11cd09ce", "depth": 1 }
}
```

- `spawnedFrom.sessionId` names the parent by its desktop id (`local_…`), not its CLI session id. The parent's own metadata file maps that desktop id to its `cliSessionId`, which is the transcript name and so the Board row's native ref. The source resolves the parent's native ref within the same scan.
- Of 43 desktop metadata files today, 7 carry `spawnedFrom` (keys always present: `sessionId`, `taskId`, `title`, `sideSession`, `name`; sometimes `sharedFolder`, `wakeParent`). Every parent named is itself in the metadata. One chain is four deep (a child that started its own side session that started another).
- `startChain` (`firstSessionId`, `depth`) appears only on recent files (3 of 7), so the rule uses `spawnedFrom`, never `startChain`.

### 2. Subagent (Agent tool) transcripts never reach the Board

Claude writes each subagent to `~/.claude/projects/<encoded cwd>/<parent session id>/subagents/agent-<agentId>.jsonl`, beside `agent-<id>.meta.json` (`agentType`, `description`, `toolUseId`, `spawnDepth`, `finished`, ...) and `agent-<id>.prefix.json`. Every line carries `"isSidechain": true`, `agentId`, and the parent's `sessionId`. 791 such files exist; none sit at the project folder's top level (`agent-*.jsonl` at depth 2: 0), and no top-level transcript starts with `isSidechain: true`.

`listClaudeSessions` reads only `<projects>/<dir>/*.jsonl`, so subagents are not listed, not stored, and not on the Board today. What Chad saw as full cards were side sessions.

### 3. Codex records a parent only for sub-agent threads

The app-server's `Thread` (`src/main/providers/codex/protocol/v2/Thread.ts`) has `parentThreadId` ("only set if this thread is a subagent") and `forkedFromId` (a fork Chad made). `SessionSource` carries `{ subagent: { thread_spawn: { parent_thread_id, depth, ... } } }` for spawned agents. Rollout headers (`session_meta.payload.source`) today: 32 `exec`, 20 `vscode`, 32 `{subagent: "review"}`, 153 `{subagent: {other: ...}}`, no forks, no `thread_spawn`.

`listCodexSessions` asks thread/list only for `cli` and `vscode`, so Codex sub-agents never reach the Board either. A fork is a session Chad started himself, so it stays a peer card.

So the rule lives in each source: an `OutsideSession` gains `parentRef` (the parent's native ref, same provider). Claude fills it from `spawnedFrom`; Codex fills it from `parentThreadId` for any thread it lists (none today, since sub-agent kinds are not listed). The watcher and Board read `parentRef` and never a provider literal.

## Decisions (Chad, 2026-11-30)

1. Side sessions only. Subagents stay off the Board (they never reached it, and there are hundreds of them); no subagent count for now.
2. A parent card's column is the most urgent of itself and its children: Needs you when any child waits on Chad (the card names the child), else Working when any child works, else its own placement.

My calls: grandchildren fold under the top visible ancestor (one level of children on a card, however deep the chain); a Codex fork stays a peer card.

## Design

### Data

- `OutsideSession.parentRef?: string | null`: the parent's native ref, same provider. Codex sets it from `Thread.parentThreadId`. Claude sets it from `spawnedFrom.sessionId`, mapped to the parent's `cliSessionId` through the same scan's desktop metadata.
- `AppState.parentRef: string | null`, the same value from the desktop metadata, so `setAppStates` stores it on every scan. That backfills rows listed before this change, whose transcripts may not move again.
- `external_sessions.parent_ref TEXT` (added column). Upsert and `setAppStates` keep a known parent when a later read has none.
- `OutsideRow.parentId: string | null`: the parent's row id when the parent is itself a tracked ('new') row, resolved in `outsideRows`; null otherwise. A filed, dismissed, archived or excluded parent has no tracked row, so its children are normal cards.

### Board

`sessionFamilies(rows, now)` in `src/shared/outside.ts` (pure, tested):

- A row is a child when its `parentId` names a row that is placed on the Board (`sessionPlacement` not null). It attaches to its top placed ancestor (cycle-safe walk).
- A child that is itself off the Board (30 days quiet) is dropped from the family.
- A family's placement: Needs you if any child is in Needs you (not done, the waiting child named), else Working if the parent or any child is Working (last seen working only when every working member is), else Recent work while any child is still in Recent work (not marked done, not aged out) though the parent sits in Previous work, else the parent's own: a card stays in Recent until every session on it is marked done or ages out (Chad, 2026-12-08). Its activity time is the newest of the family: it sorts by it and the card's age shows it. Each session's done is its own (TOOL-336): the card's check is the parent's, and each child row has its own.
- A child whose parent is not placed stays its own card.

### Card

`SessionCard` takes `children` (each with its row and placement) and `waitingOn` (the child that lifted it to Needs you).

- When `waitingOn` is set, a line under the title reads "Waiting on you in <child title>".
- A children line at the card's foot: a toggle reading "N side sessions" followed by each child's status icon (the same `CardIcon` the cards use). Collapsed by default.
- Expanded, a list of the children: status icon, title (a button that opens the child where it lives, like a card title), and its age. No Add to goal or Mark done on a child row: those stay on cards.
- Tokens only; no fills, stripes, or nested cards. The list is plain rows inside the card.

### Out of scope

Subagents; filing a family under a goal together; children of goals (filed runs).
