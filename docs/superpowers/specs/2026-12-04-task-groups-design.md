# Task groups: group, screen, send

Date: 2026-12-04. Owner: Chad. Ticket: TOOL-69. Status: decisions taken, ready to plan.

## 1. Intent

The Tasks tab collects follow-ups from two places: the ones Chad types and the ones the Tasks session takes from his
sessions' finished turns. Today each one is handled alone. Chad wants to act on them in batches: gather related tasks
into a group, screen the generated ones so only work worth an agent's time goes out, and send a group off as sessions
he then watches together on Home.

The generated tasks are the risk: sending everything the Tasks session wrote would spend agent time on stale, vague
or human-only items. The screen is also how Chad learns whether the Tasks session is producing good tasks at all, so
its verdicts are kept and fed back to it.

**It succeeds when** Chad presses Group similar, gets sensible groups, opens one, sees which generated tasks are ready
and why the others are not, sends the ready ones, and finds them on Home as one group card with a session per task,
each task on the Tasks page linking to the session working on it.

## 2. Goals, non-goals, anti-goals

Goals:
- Every task row says where it came from: **Auto** (the Tasks session made it) or **Manual** (Chad added it).
- Task groups: made by **Group similar** (one model call) or by hand; renamed; dissolved.
- **Screen and send** for a group: a model verdict on each auto task, Chad's ticks, then one session per ticked task on
  the default provider, model and effort, gathered into one Home (board) group named after the task group.
- Screen verdicts are stored, shown as a pass rate, and fed back to the Tasks session so it stops writing tasks like
  the ones screened out.
- The Tasks page uses the window's full width.

Non-goals:
- Goals. They are deprecated; nothing here creates or uses one.
- A coordinating parent agent. Orbit starts the sessions itself (Chad, 2026-12-04).
- A `tasks` field on `start_side_session`: Orbit records each task's session directly when it starts it.
- Changing Home's layout, the thread view or any other page's width.
- Closing a task automatically when its session finishes. The Tasks session already closes what later turns show
  done (auto tasks) and proposes closes for manual ones; this feature only tells it which task a session was for.

Anti-goals (failure even if it works):
- An auto task goes out without Chad seeing its verdict, or a screened-out one goes out without Chad ticking it.
- Group similar moves a task Chad already placed in a group.
- A sent group's sessions show on Home as loose cards with nothing tying them together or back to their tasks.
- The model that wrote a task is the one that grades it.

## 3. What exists today (evidence)

- Tasks rows: `todos` (`src/main/store/schema.sql`), `created_by` `chad | for_you`, `origin` `manual | session`,
  `source_provider`/`source_ref`/`source_turn`. The source turn's text is in `todo_inputs.final_text` (cleared after
  the retention window). The page is `src/renderer/foryou/ForYou.tsx`, capped at `max-width: 880px`
  (`ForYou.module.css` `.page`).
- The Tasks session (`src/main/foryou/runner.ts`, prompt in `prompt.ts`) gets batches of turn endings with the open
  list and replies with ops.
- Housekeeping (`src/main/housekeeping/`): one-off model calls with a strict JSON schema, each in a fresh empty temp
  folder, 60 s limit, on the housekeeping backend (Settings; can be off). Tasks are listed in `prompts.ts` `TASKS`.
- Sessions: `startSession` (`src/main/sessions.ts`) starts a goal-less run with provider, model, effort, folder and
  permission profile; the board shows it as a `run:<id>` card that rekeys to `provider:nativeRef`.
- Home groups: `makeGroup(db, keys, label)` (`src/main/store/board.ts`) groups at least two session cards (run keys
  allowed, up to 100); `GroupCard` shows them as one card in the most pressing member's column.
- Defaults: the preferred agent (`agent.preferred`), its `DEFAULT_MODEL`, and `defaultEffort(model)`
  (`src/shared/models.ts`).

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | One parent agent session gets the group and starts a side session per task (`start_side_session`) | Grouped under one card, agent can merge coupled tasks; nondeterministic, 8 live side sessions per card, an agent turn spent coordinating |
| **B (chosen)** | Orbit starts one session per task and puts them in a Home group named after the task group | Deterministic, every session visible at once, no cap beyond the group's 100; no agent merges coupled tasks (Chad can group them as one task by editing) |
| C | One session gets the whole group as a single prompt | Cheapest; one long serial session, no per-task status |

Chad chose B on 2026-12-04 ("use Orbit's grouping session capability and just start one child per task").

Screen and grouping calls:

| | Where they run | Trade-off |
|---|---|---|
| **Housekeeping (chosen)** | One-off call, fresh context, strict schema | Independent of the session that wrote the tasks; off when housekeeping is off |
| Tasks session | A new message kind on the persistent session | Has the list's history, but grades its own output |

My call: housekeeping, because a grader that wrote the work is not an eval.

## 5. Design

### Data (schema.sql; pre-launch, columns added in place by the existing ALTER pattern in db.ts)

- `task_groups`: `id`, `name` (1 to 60 characters), `folder` (nullable: where its manual tasks run), `created_by`
  (`chad | housekeeping`), `created_at`, `board_group_id` (nullable: the Home group of its latest send),
  `deleted_at` (soft delete).
- `todos` gains `group_id` (nullable), `run_id` (nullable: the session it was last sent to) and `sent_at`.
- `task_screens`, append-only (triggers refuse update and delete, as `todo_events`): `id`, `todo_id`, `verdict`
  (`ready | needs_detail | human_only | not_needed`), `reason` (one sentence), `rewrite` (nullable: a clearer text for
  `needs_detail`), `backend`, `model`, `at`.
- `task_sends`, append-only: `id`, `todo_id`, `screen_id` (nullable), `decision` (`sent | held`), `run_id` (nullable),
  `at`. A screened-out task Chad sent anyway, or a ready one he held, is visible here.
- Moving a task between groups is a todo event (`edited` with `groupId` in before/after), so undo and
  history keep working. A send is recorded in `task_sends` (append-only), not as a todo event.

### Labels

Each row shows a quiet tag after the text: **Auto** for `origin = session`, **Manual** for `origin = manual` (design-system
`Tag`). An auto task screened since its last edit also shows its latest verdict tag (Ready, Needs detail, Only you,
Not needed) with the reason as its tooltip. A sent task shows "Sent" with its session's title as a link that opens the
session's thread.

### The page (full width)

```
Tasks                       Screened this week: 18 of 25 ready              [Group similar]
[ quick add ..................................................................................... ]
┌ Retry and release (4)  ·· ┐ ┌ iOS checks (2)  ··        ┐ ┌ Docs cleanup (3)  ··       ┐
│ ○ Separate PR for retry  Auto Ready│ ○ Vale dashboard  Manual  │ │ ...                       │
│ ○ Flaky watcher test     Auto      │ ○ Push copy  Auto Only you│ │                           │
│              [Screen and send]     │          [Screen and send]│ │       Sent: 3 · Open on Home │
└───────────────────────────┘ └───────────────────────────┘ └───────────────────────────┘
Due          (tasks in no group)
Open         (tasks in no group)
Suggested
Done this week
[ Tell Tasks... ]
```

- `.page` loses its 880px cap and fills the content area at the board's padding.
- Group cards one per row at the page's full width (TOOL-337: the 340px grid truncated task text), on the board's
  card surface and tokens (no grey fills, no stripes). A card: name (inline rename), count, More menu (Rename,
  Dissolve), its open tasks as the same one-line `TodoRow` the ungrouped lists use (tags and source on the text's
  line; due day in the needs-you color when due), then its foot: **Screen and send** while it has
  unsent open tasks, and "Sent: N · Open on Home" once it was sent (opens Home with its group in view).
- Tasks in a group show only in its card; Due and Open list the tasks in no group, as today.
- A row's More menu gains **Move to**: each group, New group..., No group.
- A group whose tasks are all closed leaves the group list; it is kept (soft) for its history.

### Group similar

- Input: the 80 newest open tasks in no group (id, text, Auto/Manual, source session title and folder), plus the names
  of existing groups that still have open tasks. When more than 80 wait, the result line says "Looked at the 80 newest." Housekeeping task `group_tasks`, schema `{ groups: [{ name, ids, existing: name | null }] }`.
- Applied at once, never touching a task already in a group: ids that are not open and ungrouped are dropped; a group
  of one task is dropped; `existing` adds tasks to that group. One quiet line names what it did, with Undo (one event
  batch).
- Off or failed housekeeping: the button shows why ("Group similar needs housekeeping, Settings > General") or the
  error, inline; nothing is applied.

### Screen and send

Opens a dialog for the group:

```
Send "Retry and release"                       Claude · Opus 5.5 · high (your default)
 [x] Separate PR for the retry logic     Auto   Ready      ~/github/orbit
 [ ] Check the flaky watcher test        Auto   Not needed: fixed in TOOL-66 (8e1f...)
 [ ] Tidy the bakeoff output             Auto   Needs detail: which output?  [Use rewrite]
 [x] Ask Jack about the queue            Manual            Folder: [~/github/orbit v]
                                                         [Cancel]  [Send 2 sessions]
```

- On open, every auto task without a verdict since its last edit is screened (housekeeping task `screen_tasks`, up
  to 10 tasks a call, calls in parallel). Input per task: its text, its source session's title and folder, and the
  source turn's text when still kept. The prompt asks whether an agent working alone in that folder could do it now:
  `ready`; `needs_detail` with a rewrite that would make it ready; `human_only` (a call, a device check, a decision
  only Chad can make); `not_needed` (the source turn shows it done, or it restates the agent's own step). Each verdict
  is stored in `task_screens`.
- Ticks: manual tasks ticked (they are Chad's, never screened); auto tasks ticked only when `ready`. Chad can tick or
  untick anything. **Use rewrite** replaces the task's text (an `edited` event) and marks it ready without another
  call.
- Housekeeping off or a screen call failed: those tasks read "Not screened: <why>" and start unticked. Nothing is
  hidden; Chad can still tick them.
- The agent line shows the default choice: preferred agent, its `DEFAULT_MODEL`, `defaultEffort`, standard speed,
  default permission profile. Not changeable here (Chad: "with the default provider / effort").
- Folder per task: its source session's folder; tasks with none use the group's folder, picked in the dialog
  (defaulting to the folder most of the group's tasks came from, else the composer's default folder).
- **Send N sessions**: for each ticked task, `startSession` with a self-contained first message: the task text, then
  where it came from (source session title and folder) and the source turn's last 1,500 characters when kept, then
  "When done, say so plainly in your final message." Each start records `todos.run_id`, `sent_at` and a `task_sends`
  row; unticked tasks get a `held` row. With two or more sessions started, `makeGroup` gathers their `run:<id>` cards
  under the group's name and `task_groups.board_group_id` keeps it; a send that adds to a group already on Home joins
  that Home group (`joinGroup`) while it is live.
- A start that fails leaves its task unsent and names it in the dialog; the others still go.

### Feeding the Tasks session

- Each batch message gains `screened_out`: up to 10 most recent `task_screens` with a verdict other than `ready`,
  text and reason, and the prompt says not to add tasks like these.
- A turn ending from a session that was sent for tasks carries `for_tasks` (their ids), so the Tasks session can
  close the right auto tasks (and propose closes for manual ones) when that session reports them done.

### Pass rate

The header line: of auto tasks screened in the last 7 days (latest screen per task), how many were `ready`. Hidden
when none were screened.

### Settled after the builder check (my calls)

- **Auto means `origin = session`**, not `created_by = for_you`: a task Chad asked Tasks to add (Tell Tasks) is stored
  `created_by = for_you, origin = manual` and is his, so it is Manual, never screened, ticked by default, and outside
  the pass rate. This matches the Tasks prompt, which already treats `origin = manual` as Chad's.
- **Folders**: a source folder inside `<repo>/.claude/worktrees/<slug>` (removed when its change ships) maps to
  `<repo>`. Any other folder that no longer exists reads "Folder gone" in the dialog and the task uses the group's
  folder. The folder is checked when the dialog opens and again at start (`startRun` throws `Folder not found`).
- **Agent, effort and permission** are exactly what Home's prompt box starts a new session with:
  `newSessionChoice(preferred)` (preferred agent, its default model and effort, standard speed) and the remembered
  `composer.permission` (else `auto`).
- **Follow-ups a sent session produces** land in the group it was sent from: when an `add` op's `from` input is a turn
  of a run some todo was sent to, the new todo takes that todo's `group_id`. Orbit does this; the prompt is unchanged.
- **Use rewrite** writes no screen row: it edits the text (an `edited` event) and ticks the task for this send. The
  pass rate counts each task's **first** screen, so it grades the Tasks session's output, never Chad's fix; a later
  open of the dialog screens the rewritten text again like any edited task.
- **Home group lifecycle**: a send whose task group's Home group is live joins it; otherwise it makes a new Home group
  from this send's new sessions only, when they are two or more. Earlier sends' sessions are never pulled back in, so
  a session Chad took out of the group or dismissed stays where he left it.
  Renaming a task group renames its live Home group. The send path checks `GROUP_KEYS_MAX` itself (`makeGroup` does
  not).
- **Group similar's Undo** soft-deletes the groups it created and moves each task back (its events share a batch id;
  a new batch undo replays them). The todo snapshot gains `group_id`.
- **Open on Home** switches to Home and scrolls the group's card into view (cards gain their card key as a data
  attribute).
- Screen calls are made in parallel but share housekeeping's call slots (`limited`), so they queue behind other
  housekeeping; the dialog shows each task's verdict as it lands.

## 6. Testing

- Store: groups (create, rename, dissolve, soft delete), move-to with events and undo, `task_screens` and `task_sends`
  append-only triggers, pass rate.
- Housekeeping: `group_tasks` and `screen_tasks` prompts and schemas; apply rules (never regroup a grouped task,
  drop non-open ids and one-task groups); chunking at 10.
- Send: one session per ticked task on the default choice, Home group made for two or more, joined when live,
  first-message shape, partial failure, held rows.
- Tasks session: `screened_out` and `for_tasks` in batch messages.
- Renderer: Auto and Manual tags, verdict tags, group cards and their list, Due/Open showing only ungrouped tasks, Move to,
  the dialog's ticks and Use rewrite, full-width page. Screenshots in the fixture preview before any claim.

## 7. Decisions taken

- Goals are deprecated; a send makes sessions, not a goal (Chad, 2026-12-04).
- Orbit starts one session per task, grouped on Home with Orbit's existing groups (Chad, 2026-12-04).
- Screen verdicts are an eval of the Tasks session: stored, shown as a pass rate, fed back (Chad, 2026-12-04).
- Full width for the Tasks page only; Home keeps its layout (Chad, 2026-12-04).

## 8. Calls made in this spec (Chad to check)

- Grouping and screening run on housekeeping, not the Tasks session, so the grader is not the author.
- Manual tasks are never screened; auto tasks go out ticked only when Ready.
- Group similar applies at once (with Undo) instead of proposing, and never moves a task already in a group.
- Grouped tasks show only in their card; Due and Open list the rest.
- The send dialog shows the default agent and does not offer to change it.
- A sent task stays open; closing follows the Tasks session's existing rules, now told which tasks each session was for.
