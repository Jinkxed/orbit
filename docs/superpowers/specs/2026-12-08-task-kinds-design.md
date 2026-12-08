# Task kinds: Yours, Agent work and Check, each in its own place (TOOL-368)

## Why

Tasks learns from every finished agent turn. In practice most of what it adds is agent follow-up: "try X after the
update", "fix Y". On 2026-12-08 Chad had 191 open tasks. About 130 of them were Orbit checks and fixes, and the 35
that only he could do (a performance review, a DPA, a board deck) were buried among them. A list nobody can read
cannot surface anything, so the follow-up work (meetings and calendar as sources, timed nudges) waits on this.

The fix has to hold for any Orbit user, in any org and role, not just for Chad's Orbit work.

## What it does

Every task has a kind, decided when it is made:

| Kind | Means | Examples | Goes to |
|---|---|---|---|
| `yours` | Only the person can do it: a promise to someone, a decision, a deliverable, a call | "Send the DPA back to Travis", "book the review sync with Nicholas" | the Tasks page, at the top |
| `agent` | An agent could do it later in a session | "Fix dropdowns cut off in short windows", "redline section 4" | the Agent backlog on the Tasks page, until it is sent to a session |
| `check` | Confirm something after a change: try it, look at it, verify it | "After the update, try the pinned tab drag" | the board card of the session that made the change, and a collapsed Checks section |

### Goals

- The Tasks page shows the user's own work first, without the agent and check noise.
- Agent work waits in its own backlog and goes to work the way any task does today: sent to a session.
- Checks live with the work they check and clear themselves.
- Works for any user in any role, and every part hides when it has nothing to show.

### Non-goals

- New sources (meetings, calendar, Slack) and timed nudges to Needs you or the dot. That is the next project.
- Ranking within Yours beyond what exists today (Due, Open).
- Orbit filing tracker tickets. A ticket comes from the session the work is sent to, which files it the way that
  project's instructions say (Chad, 2026-12-08: "it shouldn't file Linear automatically unless it's sent to a session
  anyway, this is how sessions work").

### Anti-goals

- Orbit writes to any tracker itself.
- A task disappears without a trace. Every close by Orbit says why and can be undone, as today.
- Checks become invisible because their card left Home.

## Approaches considered

- **A. Orbit routes each kind (picked).** Orbit owns the behavior for every user; the dot gets a copy of agent work
  when it is set up.
- **B. Three lanes inside Orbit only.** This is close to what A became once filing was dropped.
- **C. Hand agent work to each user's own agent to file as it likes.** Behavior depends on each person's setup; Chad
  rejected it in favor of Orbit handling it.

Chad picked A on 2026-12-08. An automatic filer (Orbit files agent work into the project's tracker once the project is
opted in) was designed and then dropped the same day: the session that does the work files its ticket.

## Design

### 1. The kind

- `todos.kind TEXT NOT NULL DEFAULT 'yours'` with a CHECK of `yours | agent | check`, and `todos.kind_at INTEGER`
  (when the kind was set), added in `schema.sql` and through `addMissingColumns` in `db.ts`, plus
  `idx_todos_kind (kind, state)`. `Todo.kind` in `shared/types.ts`; `toTodo`, `CreateTodoInput`, `updateTodo`, the undo
  `Snapshot` and `TodoPatch` carry it, so moving a task between kinds is an ordinary edit with undo. Setting `kind`
  sets `kind_at`.
- Manual tasks (QuickAdd, Tell) are `yours` unless Chad's words say otherwise.
- The Tasks session's add op gains a required `kind` (`OUTPUT_CONTRACT`, `ForYouOp`, `validateOps`). An add from a
  turn ending without a valid kind is dropped, like any other invalid op. The edit op may change `kind`.
- The system prompt defines the three kinds in role-neutral words. The rule that matters most: anything an agent could
  do in a later session is `agent`, anything that only confirms a change is `check`, and only work that needs the
  person is `yours`. The `FOLLOW_UP` text keeps its existing exclusions.
- `openEntries` sends `kind` so the session can merge and close within a kind.

### 2. Relabeling what is already open

Open tasks made before this change have no real kind (`kind_at` NULL). On each launch, while open
`origin = 'session'` tasks with no `kind_at` exist, Orbit runs a new housekeeping task `kind_tasks` (tool-less,
chunked like `screen_tasks`) that returns `{id, kind}` per task. Results are applied in one batch with a `batch_id`,
so `undoBatch` reverses it. A task left out of an answer, a failed chunk, or a task closed during the pass and
reopened later stays `yours` (visible, never hidden) and unlabeled, so the next launch asks about it again; with none
left, no call is made. An answer for a task whose text changed while it was asked is not applied. Manual tasks stay
`yours`. Relabeled tasks get `kind_at` = the time of the pass.

### 3. The Tasks page

- The existing sections (Due, Open, Suggested) and groups show `yours` only. Done this week shows every kind with
  why it closed, so a stale or session-done check can be undone there.
- A collapsed **Agent backlog** section below Open lists `agent` tasks, with their source, Play, and the group and
  send tools as today. Sending is how agent work gets done; the session it starts files a ticket if its project works
  that way, and Orbit's ticket detection shows it on the card.
- A collapsed **Checks** section at the bottom lists open `check` tasks grouped by their source session (title,
  opens the session), each with tick and dismiss. Closed by default, so it adds no noise.
- A task's kind can be changed from its More menu: Move to Yours, Agent backlog or Checks.

### 4. Checks on the card

- `SessionRow.checks?: {id, text}[]`: open `check` tasks whose `(source_provider, source_ref)` is the row's session,
  populated in `sessions.ts` beside `ticketsField` and broadcast with the other row data.
- A `ChecksChip` in the card's foot meta line, beside the git chip, modeled on `TicketChip`: "2 checks", hover lists
  them, click opens a menu where each can be ticked done or dismissed.
- A check closes when: the user ticks it; a later turn ending shows it done (the Tasks session's existing close op);
  the session is marked done (closed by `for_you`, why "session marked done"); or 7 days after `kind_at` (why
  "stale"). The last two run in main on the existing change events and a daily sweep, record a `closed` event, and
  can be undone from Done this week. A check reopened, or whose close is undone, starts its 7 days again, so an undo
  holds. A check made, or made a check (by Tasks, Tell, the relabel or an edit), while its session's done mark holds
  closes the same way once that write has finished, in its own write tagged with the mark's batch (after each Tasks
  batch, Tell, relabel chunk or edit, with the sweep as a backstop that runs before the stale close), never inside the
  write that made it. A check Chad brings back himself while it is a check, at or after the mark (a reopen, an undo of
  its close, delete or kind change), stays open; a reopen from before it became a check does not count. Marking the
  session again while its mark holds keeps the first mark and leaves such a check open. Marking it not done reopens the checks that done mark
  closed (an earlier, lapsed mark's closes and hand closes stay closed). Undoing the relabel batch restores the kind
  and leaves the task closed, as yours, in Done this week.
- Checks with no source session (rare: Tell) show in the Checks section under "No session".

### 5. Agent work in sessions

Nothing new is built for this beyond the lane: Play and the group's Screen and send already start sessions, and
`tasksForRef` already feeds the sent session's turn endings back so Tasks closes what it finished. The kind only
decides where the task waits.

### 6. The dot

When the dot's updates are on, `DotUpdates` gains one reason, `agent` ("Agent work: 'text'"), for new agent tasks,
keyed by todo id and batched with the existing quiet time and floor, dropped if the task closes before the post. New
means made since the dot's last read: an older task relabeled or moved into the Agent backlog is not posted. The dot is
a copy; Orbit's own list stays the source.

### 7. Close reasons

`todo_events` gains a `why TEXT` column (through `addMissingColumns`); `record` stores the why of closes made by
`for_you` (the Tasks session's close ops already carry one, today dropped), so Done can show "session marked done",
"stale" or the session's reason.

## Calls made after the builder check (mine, for Chad to check)

- **Groups hold one kind.** Group similar runs within Yours and within the Agent backlog separately. Moving a task to
  another kind takes it out of its group. The relabel pass takes non-`yours` tasks out of existing groups.
- **Checks go stale from `kind_at`,** so relabeling does not close old checks at once.
- **Checks also live in a collapsed section on Tasks** (Chad did not answer this one; my recommendation), so a check
  whose card has left Home is still reachable.

## Constraints

- No vendor-specific code: kinds, lanes and checks are tracker-agnostic.
- Tests run on the real store with temp data roots; housekeeping calls are faked at the `Housekeeper` seam.

## Left to the builder

- Exact copy for section heads, the chip and menus, within the existing design system.
- The `kind_tasks` prompt wording and JSON schema; the kind definitions in the Tasks system prompt.
- Chunk sizes.
