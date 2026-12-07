CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  icon TEXT,
  color TEXT,
  tab_position INTEGER,
  tab_open INTEGER NOT NULL DEFAULT 1,
  home_folder TEXT,
  done_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- goal_id is null for a goal-less run's step (a session started from the board, not under a goal).
CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  goal_id TEXT REFERENCES goals(id),
  instruction TEXT NOT NULL,
  action TEXT,
  parent_step_id TEXT,
  created_at INTEGER NOT NULL
);

-- goal_id is null for a goal-less run ("loose run"): started from the board's composer, or an outside session replied
-- to in Orbit. Goal views never read it; done_at is when Chad marked it done (epoch ms).
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id),
  goal_id TEXT REFERENCES goals(id),
  provider TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  fast INTEGER NOT NULL DEFAULT 0,
  permission_profile TEXT,
  folder TEXT,
  native_ref TEXT,
  origin TEXT NOT NULL DEFAULT 'orbit',
  status TEXT NOT NULL,
  error TEXT,
  has_output INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  generated_title TEXT,
  update_line TEXT,
  files_truncated INTEGER NOT NULL DEFAULT 0,
  artifacts_scanned_at INTEGER,
  artifacts_scanned_seq INTEGER NOT NULL DEFAULT 0,
  recovery_checked_at INTEGER,
  started_at INTEGER,
  last_event_at INTEGER,
  ended_at INTEGER,
  output_seen_at INTEGER,
  -- Tasks' mark: JSON {key, endedAt} of the newest completed turn queued (or seen); key null when none had
  -- completed yet. Null until the run is first seen. Only completed turns after it are queued (todo_inputs).
  followups_through TEXT,
  done_at INTEGER,
  -- The session a run was started under from Orbit's thread view, as provider:native_ref (the shape of
  -- external_sessions.parent_ref); null for a session of its own.
  parent_ref TEXT,
  -- When the run's latest completed turn ended (ms), once housekeeping judged it to end on a question or choice
  -- written as text (no question card records it); null when not, and once any later turn ends. It stops counting
  -- once Chad starts a later step in the goal (RUN_WAITS_ON_YOU_SQL).
  waits_on_you_at INTEGER,
  -- A kept Claude run's turn state (JSON: gen, busy, heldText, dropping, speedNotice), written whenever it changes, with
  -- the events of the line that changed it. Null for other runs.
  keeper_state TEXT,
  -- Each keeper generation's last stdout line handled (JSON: gen to line number), written with that line's events, so a
  -- reattach handles each kept line once. Null for other runs.
  keeper_lines TEXT,
  -- When Chad's Stop began, while it is still under way (a Claude run waits for the turn that cancels its loops); null
  -- otherwise, and cleared at launch: no Stop outlives the Orbit that began it.
  stopping_at INTEGER,
  -- What the run's last Stop said it fell short of (the run's error it set), when it left something running it could
  -- not stop (a Codex goal whose pause was refused): Stop stays offered until a Stop confirms it, and a retry replaces
  -- or clears that error and no other. Empty when it said nothing; null when no Stop is unfinished.
  stop_shortfall TEXT
);

CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);
-- A run's events of given types (its thread's notices, its last turn's end) without reading the rest of the run's.
CREATE INDEX IF NOT EXISTS idx_events_run_type ON events(run_id, type, seq);
-- A run's turn starts by time, for the week's agent hours (drivenTurnMs, and outsideTurnMs's check for turns Orbit drove).
CREATE INDEX IF NOT EXISTS idx_events_turn_started ON events(run_id, at) WHERE type = 'turn.started';

CREATE TABLE IF NOT EXISTS pending_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  provider_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt TEXT,
  state TEXT NOT NULL,
  answer TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  UNIQUE (run_id, provider_request_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS for_you_session (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  -- Set when the session was retired (rotation, or it could not be resumed or started); the newest unretired row is current.
  retired_at INTEGER,
  -- Set once a retired session has left its provider's app list (Codex: archived); until then each launch retries.
  -- A provider with no such list (Claude) never sets it, and its rows are passed over.
  archived_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_steps_goal ON steps(goal_id);
CREATE INDEX IF NOT EXISTS idx_runs_goal ON runs(goal_id);
CREATE INDEX IF NOT EXISTS idx_runs_step ON runs(step_id);
CREATE INDEX IF NOT EXISTS idx_runs_native_ref ON runs(provider, native_ref);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  path TEXT NOT NULL,
  UNIQUE (goal_id, path)
);

CREATE TABLE IF NOT EXISTS artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id),
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- The file's stat when this version was recorded: a read that finds the same one skips the rehash.
  mtime_ms REAL NOT NULL,
  ctime_ms REAL NOT NULL,
  ino INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id),
  recorded_at INTEGER NOT NULL,
  UNIQUE (artifact_id, sha256)
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('candidate', 'confirmed', 'dismissed')),
  made_by TEXT NOT NULL CHECK (made_by IN ('chad', 'generated')),
  source_run_id TEXT REFERENCES runs(id),
  evidence TEXT NOT NULL DEFAULT '[]',
  source TEXT CHECK (source IN ('lookup')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decisions_goal ON decisions(goal_id);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id),
  from_run_id TEXT REFERENCES runs(id),
  packet TEXT NOT NULL,
  removed TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- A step starts with at most one handoff; run reads join on it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_handoffs_step ON handoffs(step_id);

CREATE TABLE IF NOT EXISTS comparisons (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL UNIQUE REFERENCES steps(id),
  goal_id TEXT NOT NULL REFERENCES goals(id),
  kind TEXT NOT NULL CHECK (kind IN ('second_opinion', 'review', 'adopt')),
  source_run_id TEXT REFERENCES runs(id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('answer', 'file')),
  target_run_id TEXT,
  target_version_id TEXT,
  target_sha256 TEXT,
  snapshot_path TEXT,
  answer_text TEXT,
  packet TEXT NOT NULL,
  removed TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comparisons_goal ON comparisons(goal_id);

-- Sessions started outside Orbit (the Claude desktop app or terminal, the Codex app or CLI), noticed by the outside
-- watcher. Listing only ever adds or refreshes rows; a session reaches a goal (state filed, run_id set) only through
-- Chad's file action, and a dismissed one stays dismissed. Times are epoch ms.
CREATE TABLE IF NOT EXISTS external_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  folder TEXT,
  title TEXT,
  first_message TEXT NOT NULL,
  last_activity_at INTEGER NOT NULL,
  suggested_goal_id TEXT REFERENCES goals(id),
  suggestion_source TEXT CHECK (suggestion_source IN ('folder', 'generated')),
  state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'filed', 'dismissed')),
  run_id TEXT REFERENCES runs(id),
  -- When housekeeping was last asked for a goal suggestion (epoch ms); null when never.
  suggestion_tried_at INTEGER,
  -- Where it was started: 'claude' (the desktop app), 'codex_app' or 'terminal' (a CLI); null for a row listed before
  -- this was stored (read as the provider's app).
  started_in TEXT,
  -- Once filed, what the watcher last read of the provider's record: the last turn's status, the newest write
  -- (epoch ms), and the end time (epoch ms) of the newest completed turn imported into the run.
  last_turn TEXT,
  record_activity_at INTEGER,
  imported_through INTEGER,
  -- When Chad continued it in Orbit (epoch ms): from then Orbit drives the run and the watcher leaves it alone.
  driven_at INTEGER,
  -- The record's signature at the last observation: 'listed:' and the listed activity (Claude: the transcript's mtime;
  -- Codex: the thread's updatedAt as thread/list gives it) when its provider was listed that scan, else null. A record
  -- whose listed activity still matches is not read again.
  record_sig TEXT,
  -- When the session started (epoch ms), as the listing or its record found it (the earliest known); null when
  -- unknown. The filed run's started_at stays its filing time so runs keep their order.
  session_started_at INTEGER,
  -- Claude desktop's own id for the session (local_…), for opening it there; null for other sessions.
  desktop_session_id TEXT,
  -- 1 while its record's last turn waits on a question the agent asked Chad.
  awaiting_user INTEGER,
  -- 1 while Claude desktop says it waits on Chad since the app quit.
  desktop_awaiting INTEGER,
  -- 1 when housekeeping judged its last completed turn to end on a question or choice written as text, so it waits on
  -- Chad; 0 when judged otherwise. waiting_judged_at is the record_activity_at that judgment was for: a newer record
  -- is judged again, and until then waits_on_you only counts while record_activity_at still equals it.
  -- waiting_turn_ended_at is when the judged turn ended (the record's time when it gives none): a filed session's
  -- judgment stops counting once Chad starts a later step in its goal (RUN_WAITS_ON_YOU_SQL).
  waits_on_you INTEGER,
  waiting_judged_at INTEGER,
  waiting_turn_ended_at INTEGER,
  -- Background jobs (shells, subagents) its record showed started and not yet ended when last read, as JSON (a
  -- BackgroundJob list); null: none. The count is its length. (Databases from before keep an unused background_jobs.)
  background_job_list TEXT,
  -- While its record's last turn runs: that turn's latest step (its newest tool call, else a line of its text) as JSON
  -- (a SessionStep), as last read; null otherwise. Read for a tracked session and a filed one Orbit only observes.
  session_step TEXT,
  -- Whether a live Claude process holds it now (1: desktop or terminal), none does (0), or unknown (null: not a Claude
  -- session, or not probed). Background jobs count only while it is not known gone.
  desktop_running INTEGER,
  -- When Chad last looked at it (epoch ms): focused in Claude desktop or opened from Orbit, whichever is later.
  seen_at INTEGER,
  -- When Chad marked it done (epoch ms): finished with it, so it sits in Previous work until it is active again.
  marked_done_at INTEGER,
  -- Tasks' mark, as on runs.followups_through.
  followups_through TEXT,
  -- The native ref of the session (same provider) that started it as a side session; null when none is known.
  parent_ref TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, native_ref)
);

CREATE INDEX IF NOT EXISTS idx_external_sessions_state ON external_sessions(state, last_activity_at);
CREATE INDEX IF NOT EXISTS idx_external_sessions_run ON external_sessions(run_id);

-- Turns of outside sessions (Claude and Codex) as their own records show them, for the week's agent hours: one row per
-- turn, keyed by its start (epoch ms) and its provider identity. ended_at is null while the turn runs; a later read of
-- the record moves it. Orbit's own turns are not here: they are counted from the events table.
CREATE TABLE IF NOT EXISTS agent_turns (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- The provider's identity for the turn (a Codex turn id, the uuid of the Claude line that began it), which a fork's
  -- copy of the turn shares; '' when the record gives none. Copies are counted once by it. It is part of the key
  -- because Codex records starts in whole seconds, so two turns of one thread can share a start.
  turn_key TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (provider, native_ref, started_at, turn_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_turns_started ON agent_turns(started_at);

-- The activity (epoch ms) each outside session's turns were last read into agent_turns at: the hours scan reads a
-- session again only once its activity moves past it. It is also the last known activity that ends a turn left open once
-- its session goes quiet, when the session's listing is gone.
CREATE TABLE IF NOT EXISTS agent_turn_reads (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  activity INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref)
);

-- Linear tickets sessions created or any of their Linear calls returned, read from the sessions' own tool calls and
-- results (Orbit has no Linear connection). Two clocks: title, description and url are guarded by updated_at, Linear's
-- updatedAt as a result gave it (ISO text); status and status_type by state_at, the time that state held (a result's
-- updatedAt, else its result line's time; for the refresh lookup, when the lookup started; null when unknown, and a
-- state of unknown time only fills a ticket with none). url is null until a result names it (get_issue and list_issues
-- results carry none). refreshed_at is when the refresh lookup last asked about it, found or not. Times other than
-- updated_at are epoch ms.
CREATE TABLE IF NOT EXISTS linear_tickets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  url TEXT,
  status TEXT,
  status_type TEXT,
  updated_at TEXT,
  state_at INTEGER,
  refreshed_at INTEGER
);

-- The session that created each ticket, keyed by the ticket alone: the first session recorded as creating it keeps it
-- (a forked transcript repeats its parent's creation). created_at (epoch ms) is when Linear created it, else when the
-- creating result line was written, else when it was read; creation order is created_at, then rowid. A ticket only
-- seen has no row.
CREATE TABLE IF NOT EXISTS session_tickets (
  ticket_id TEXT PRIMARY KEY REFERENCES linear_tickets(id),
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_tickets_session ON session_tickets(provider, native_ref);

-- How far each of a session's records has been read for tickets: its own record and, for Claude, its subagents'
-- records. Per file: the byte offset the next read starts at, and when it was read (epoch ms; 0 to read it again next
-- pass). A session with no record yet has one row with an empty path. The rows of a session no pass reads any more
-- (gone, or dismissed) are removed together once its newest read is longer ago than the retention window
-- (pruneScans). Any other session keeps its rows however long idle, since one without a row reads as never
-- scanned.
CREATE TABLE IF NOT EXISTS ticket_scans (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  scanned_to INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref, path)
);

-- How far each of a session's records has been read for token usage, kept as ticket_scans is (the same rules for an
-- empty path, a read again, and pruning: pruneScans), with the usage reader's state where the read stopped
-- (reader_state, JSON: the last request counted, so one whose lines straddle two reads counts once, and the model a
-- record named before lines that do not; null for a fresh reader).
CREATE TABLE IF NOT EXISTS usage_scans (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  scanned_to INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL,
  reader_state TEXT,
  PRIMARY KEY (provider, native_ref, path)
);

-- The tokens each of a session's records used, read up to its usage_scans row's scanned_to: summed per model and
-- variant (a sorted, comma-joined set such as 'fast' or 'long,us'; '' for none) in the units each provider bills, input
-- not counting the cached part. Tokens, not dollars, so a price change in a release reprices every session, and a model
-- the price table learns later is counted back to its first use. Only the long-context line is fixed when read (per
-- provider, LONG_PROMPT_ABOVE): a tier a provider later draws elsewhere needs its records read again. Every row belongs to its record's usage_scans row,
-- written first, and goes with it (a record no longer listed, or a session whose scans were pruned); a record read
-- again from its start (replaced, or a path seen first) has its rows replaced.
CREATE TABLE IF NOT EXISTS record_usage (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  model TEXT NOT NULL,
  variant TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  web_searches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, native_ref, path, model, variant),
  FOREIGN KEY (provider, native_ref, path) REFERENCES usage_scans (provider, native_ref, path) ON DELETE CASCADE
);

-- Claude cloud routines, read from sessions' own RemoteTrigger calls and results by the ticket scan (Orbit has no
-- claude.ai login). Per routine, the newest result that showed it, by seen_at (that result line's time, epoch ms),
-- whatever order records are read in; a field that result did not carry (a list has no next_run_at, a create no
-- last_run) keeps the stored value. enabled is 0 or 1, null when unknown; next_run_at and the last_run times are ISO
-- as shown; last_run_seen_at is the time of the result that showed the last run (epoch ms; a kept last run keeps its
-- own). Never the routine's prompt, connectors or failure text.
CREATE TABLE IF NOT EXISTS claude_routines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron_expression TEXT,
  enabled INTEGER,
  ended_reason TEXT,
  suspension_reason TEXT,
  next_run_at TEXT,
  last_run_status TEXT,
  last_run_fired_at TEXT,
  last_run_finished_at TEXT,
  last_run_session_id TEXT,
  last_run_seen_at INTEGER,
  seen_at INTEGER NOT NULL
);

-- A routine's recent runs from every list_runs result for it, merged by run id (each run as its newest result showed
-- it, seenAt being that result line's time, epoch ms): JSON [{id, status, workerStatus, createdAt, url, seenAt}],
-- newest first, capped. Apart from claude_routines, so runs read before the routine itself are kept.
CREATE TABLE IF NOT EXISTS claude_routine_runs (
  routine_id TEXT PRIMARY KEY,
  runs TEXT NOT NULL
);

-- The newest complete RemoteTrigger list (one row): the routine ids it held, as JSON, and its result line's time. A
-- routine it leaves out that no result showed since was deleted, and is not shown.
CREATE TABLE IF NOT EXISTS claude_routine_list (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  ids TEXT NOT NULL,
  seen_at INTEGER NOT NULL
);

-- Claude artifacts the sessions' own Artifact calls showed, by address (https://claude.ai/artifact/<id>). published_at
-- is the newest publish result's line time (epoch ms; null when only a read showed it) and session_id the Claude
-- session whose line that was; title the newest title any result gave, at title_at; deleted_at the newest delete, which
-- hides it until a newer publish. Never a page's files, its data, or a result's other text.
CREATE TABLE IF NOT EXISTS claude_artifacts (
  url TEXT PRIMARY KEY,
  title TEXT,
  title_at INTEGER,
  published_at INTEGER,
  session_id TEXT,
  deleted_at INTEGER
);

-- The folder a session works in now, when it is not the one it started in: a session started in a main checkout
-- that moved into a worktree (Claude's EnterWorktree, or a cd that lasts), as its record's newest line names it. The
-- git chip, the worktree badge and the worktree cleanup on done follow it; the folder the session started in stays
-- its name, where it resumes and what its goal suggestion reads. No row: it works where it started.
CREATE TABLE IF NOT EXISTS session_work_folders (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  folder TEXT NOT NULL,
  PRIMARY KEY (provider, native_ref)
);

-- Where each session folder's code stands in git, as Orbit last read it from the folder's own repository (never a
-- fetch), keyed by the absolute folder. head_sha is HEAD's full sha (null before a first commit); state is a GitState;
-- changed counts the files the working tree changed and ahead the commits the base branch lacks; base is that branch's
-- name (null when the repository has none Orbit could tell); common_dir is the repository's common git dir, where a
-- removed worktree's last commit is checked once; toplevel is the root of the worktree the folder read in, so a folder
-- read in another root (its worktree's .git went first, mid-removal) counts as gone rather than taking the outer
-- repository's state. gone is 1 once the folder no longer exists or is found mid-removal: the row then keeps the last
-- state read (merged once that check finds it) until the folder reads in its own root again.
CREATE TABLE IF NOT EXISTS git_progress (
  folder TEXT PRIMARY KEY,
  branch TEXT,
  head_sha TEXT,
  state TEXT NOT NULL,
  changed INTEGER NOT NULL,
  ahead INTEGER NOT NULL,
  base TEXT,
  common_dir TEXT NOT NULL,
  toplevel TEXT NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0
);

-- A session's own name, once Chad renamed it in Orbit or Orbit read a title from its provider app. It comes before
-- every other title rule wherever the session shows. sync tracks a rename Orbit is pushing to the app: null when in
-- step (or Orbit-only), 'queued' until the session's process is next open, 'sending' while posted, 'failed' with
-- sync_error saying why. app_title is the last title read from the app; null until one was. Times are epoch ms.
CREATE TABLE IF NOT EXISTS session_titles (
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  app_title TEXT,
  sync TEXT CHECK (sync IN ('queued', 'sending', 'failed')),
  sync_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, native_ref)
);

-- Follow-ups (the Tasks tab). Dates are YYYY-MM-DD, times epoch ms. A todo is soft deleted, never removed.
CREATE TABLE IF NOT EXISTS todos (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  due_on TEXT,
  goal_id TEXT REFERENCES goals(id),
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'session')),
  -- The session it came from (provider and native ref, as external_sessions keys them) and the turn's key.
  source_provider TEXT,
  source_ref TEXT,
  source_turn TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'dismissed')),
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'for_you')),
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by TEXT CHECK (closed_by IN ('chad', 'for_you')),
  deleted_at INTEGER,
  -- The task group it is in (task_groups), and the run it was last sent to and when; null when none.
  group_id TEXT REFERENCES task_groups(id),
  run_id TEXT,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_todos_state ON todos(state, closed_at);
CREATE INDEX IF NOT EXISTS idx_todos_source ON todos(source_provider, source_ref);

-- Every change to a todo, append-only (the triggers refuse an update or delete). before and after are JSON snapshots
-- of the fields the change touched, so undo restores `before` and appends a new event.
CREATE TABLE IF NOT EXISTS todo_events (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  kind TEXT NOT NULL CHECK (kind IN ('added', 'edited', 'closed', 'reopened', 'merged', 'dismissed')),
  "by" TEXT NOT NULL CHECK ("by" IN ('chad', 'for_you')),
  before TEXT,
  after TEXT NOT NULL,
  batch_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_todo_events_todo ON todo_events(todo_id);
CREATE TRIGGER IF NOT EXISTS todo_events_no_update BEFORE UPDATE ON todo_events BEGIN
  SELECT RAISE(ABORT, 'todo_events is append-only');
END;
CREATE TRIGGER IF NOT EXISTS todo_events_no_delete BEFORE DELETE ON todo_events BEGIN
  SELECT RAISE(ABORT, 'todo_events is append-only');
END;

-- Changes the Tasks session proposed instead of making (Suggests only mode, and a close of a manual todo).
CREATE TABLE IF NOT EXISTS todo_suggestions (
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  target_id TEXT REFERENCES todos(id),
  batch_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'dismissed', 'stale')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_todo_suggestions_state ON todo_suggestions(state, created_at);

-- Turn endings queued for the Tasks session: one per completed turn of tracked work (outside sessions, filed runs,
-- Orbit's runs), keyed by the turn key (16 hex characters of SHA-256 over endedAt and the final answer). final_text
-- is the answer's last 4,000 characters; app_summary (JSON) and wrap_up come from the app's state for the newest
-- turn only. consumed_at is set once a batch carrying the item has been applied; the row stays (a todo taken from it
-- names its session and turn), and its final_text, app_summary and wrap_up are cleared once that was longer ago
-- than the retention window (clearConsumedText; final_text to the empty string, since the column is NOT NULL).
CREATE TABLE IF NOT EXISTS todo_inputs (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  native_ref TEXT NOT NULL,
  turn_key TEXT NOT NULL,
  session_title TEXT,
  folder TEXT,
  goal_id TEXT REFERENCES goals(id),
  final_text TEXT NOT NULL,
  app_summary TEXT,
  wrap_up TEXT,
  queued_at INTEGER NOT NULL,
  consumed_at INTEGER,
  UNIQUE (native_ref, turn_key)
);
CREATE INDEX IF NOT EXISTS idx_todo_inputs_pending ON todo_inputs(consumed_at, queued_at);

-- Tasks gathered to screen and send together (the Tasks page's group cards). name is 1 to 60 characters; folder is
-- where its tasks with no usable source folder run. board_group_id is the Home group of its latest send. A group is
-- soft deleted (dissolved): batch_id is the batch that created it and dissolved_batch_id the one that dissolved it,
-- so undoing either batch reverses it.
CREATE TABLE IF NOT EXISTS task_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT,
  created_by TEXT NOT NULL CHECK (created_by IN ('chad', 'housekeeping')),
  created_at INTEGER NOT NULL,
  board_group_id TEXT REFERENCES board_groups(id),
  batch_id TEXT,
  dissolved_batch_id TEXT,
  deleted_at INTEGER
);

-- Each screen of a task by housekeeping, append-only: could an agent working alone do it now? text is the task's text
-- it judged (a screen is the task's current one while that is still its text); rewrite is a clearer text, only for
-- needs_detail. The pass rate reads each task's first screen.
CREATE TABLE IF NOT EXISTS task_screens (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  text TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('ready', 'needs_detail', 'human_only', 'not_needed')),
  reason TEXT NOT NULL,
  rewrite TEXT,
  backend TEXT NOT NULL,
  model TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_screens_todo ON task_screens(todo_id, at);
CREATE INDEX IF NOT EXISTS idx_task_screens_at ON task_screens(at);
CREATE TRIGGER IF NOT EXISTS task_screens_no_update BEFORE UPDATE ON task_screens BEGIN
  SELECT RAISE(ABORT, 'task_screens is append-only');
END;
CREATE TRIGGER IF NOT EXISTS task_screens_no_delete BEFORE DELETE ON task_screens BEGIN
  SELECT RAISE(ABORT, 'task_screens is append-only');
END;

-- Each send decision for a task, append-only: sent (with the run it started) or held back by Chad, and the screen
-- he saw when he decided (null when it had none).
CREATE TABLE IF NOT EXISTS task_sends (
  id TEXT PRIMARY KEY,
  todo_id TEXT NOT NULL REFERENCES todos(id),
  screen_id TEXT REFERENCES task_screens(id),
  decision TEXT NOT NULL CHECK (decision IN ('sent', 'held')),
  run_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_sends_todo ON task_sends(todo_id);
CREATE TRIGGER IF NOT EXISTS task_sends_no_update BEFORE UPDATE ON task_sends BEGIN
  SELECT RAISE(ABORT, 'task_sends is append-only');
END;
CREATE TRIGGER IF NOT EXISTS task_sends_no_delete BEFORE DELETE ON task_sends BEGIN
  SELECT RAISE(ABORT, 'task_sends is append-only');
END;

-- Saved attachments known to be named, by id (the uuid a file is saved under): those of a reply sent into a live
-- session, noted as it goes since no event records it, and those the retention sweep found a stored message event to
-- name, kept so the events are not read for them again. Rows are only ever added. A file with no row here is not yet
-- unnamed: the sweep reads the message events before it removes one, and never removes one saved before this record
-- began (attachmentRefs.ts keeps when in settings; retention.ts).
CREATE TABLE IF NOT EXISTS attachment_refs (
  id TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Chad's board arrangement. A group is a stacked card of session cards; a dissolved group is soft deleted
-- (dissolved_at set) and keeps no members. Times are epoch ms.
CREATE TABLE IF NOT EXISTS board_groups (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  dissolved_at INTEGER
);

-- One row per board card Chad arranged, by its card key (src/shared/board.ts): `provider:nativeRef` or `run:<id>` for
-- a session, `goal:<id>`, `group:<id>`. group_id is the live group a session card is in; pinned_at is when Chad pinned
-- it and pin_position its place in the pinned tabs (a new pin goes last; Chad can reorder). A row with neither a group
-- nor a pin is removed.
CREATE TABLE IF NOT EXISTS board_cards (
  card_key TEXT PRIMARY KEY,
  group_id TEXT REFERENCES board_groups(id),
  pinned_at INTEGER,
  pin_position INTEGER
);
CREATE INDEX IF NOT EXISTS idx_board_cards_group ON board_cards(group_id);

-- Search over goal titles, decisions, file paths and run titles. The triggers keep search_index in step with the
-- tables; rebuildSearchIndex (search.ts) refills it when it is empty at launch. search_index is the keyed content
-- table, so a trigger finds the rows it replaces by (kind, ref_id) through an index; search_fts indexes its text and
-- follows it row by row (by rowid). Trigram matches any 3+ character substring.
CREATE TABLE IF NOT EXISTS search_index (
  id INTEGER PRIMARY KEY,
  goal_id TEXT,
  kind TEXT,
  ref_id TEXT,
  text TEXT
);
CREATE INDEX IF NOT EXISTS idx_search_index_ref ON search_index(kind, ref_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  text, content = 'search_index', content_rowid = 'id', tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS search_fts_ins AFTER INSERT ON search_index BEGIN
  INSERT INTO search_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS search_fts_del AFTER DELETE ON search_index BEGIN
  INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

-- What the index holds, defined once: rebuildSearchIndex copies it whole, each trigger copies one ref's rows. A run is
-- indexed under its title and, when different, its generated title (one row each, same ref_id). Dropped first so a
-- reapplied schema replaces it.
DROP VIEW IF EXISTS search_rows;
CREATE VIEW search_rows (goal_id, kind, ref_id, text) AS
  SELECT id, 'goal', id, title FROM goals
  UNION ALL SELECT goal_id, 'decision', id, text FROM decisions WHERE state != 'dismissed'
  UNION ALL SELECT goal_id, 'file', id, path FROM artifacts
  UNION ALL SELECT goal_id, 'run', id, title FROM runs WHERE title IS NOT NULL AND title != ''
  UNION ALL SELECT goal_id, 'run', id, generated_title FROM runs
    WHERE generated_title IS NOT NULL AND generated_title != '' AND generated_title IS NOT title;

CREATE TRIGGER IF NOT EXISTS search_goal_ins AFTER INSERT ON goals BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'goal' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_goal_upd AFTER UPDATE OF title ON goals BEGIN
  DELETE FROM search_index WHERE kind = 'goal' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'goal' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_goal_del AFTER DELETE ON goals BEGIN
  DELETE FROM search_index WHERE kind = 'goal' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_decision_ins AFTER INSERT ON decisions BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'decision' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_decision_upd AFTER UPDATE OF text, state ON decisions BEGIN
  DELETE FROM search_index WHERE kind = 'decision' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'decision' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_decision_del AFTER DELETE ON decisions BEGIN
  DELETE FROM search_index WHERE kind = 'decision' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_artifact_ins AFTER INSERT ON artifacts BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'file' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_artifact_upd AFTER UPDATE OF path ON artifacts BEGIN
  DELETE FROM search_index WHERE kind = 'file' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'file' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_artifact_del AFTER DELETE ON artifacts BEGIN
  DELETE FROM search_index WHERE kind = 'file' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_run_ins AFTER INSERT ON runs BEGIN
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'run' AND ref_id = new.id;
END;
-- Dropped and recreated, like search_rows, so a database made before goal_id joined the list gets it (filing a run moves its rows).
DROP TRIGGER IF EXISTS search_run_upd;
CREATE TRIGGER search_run_upd AFTER UPDATE OF title, generated_title, goal_id ON runs BEGIN
  DELETE FROM search_index WHERE kind = 'run' AND ref_id = old.id;
  INSERT INTO search_index (goal_id, kind, ref_id, text) SELECT * FROM search_rows WHERE kind = 'run' AND ref_id = new.id;
END;
CREATE TRIGGER IF NOT EXISTS search_run_del AFTER DELETE ON runs BEGIN
  DELETE FROM search_index WHERE kind = 'run' AND ref_id = old.id;
END;

-- Messages Orbit holds for a run (kind 'run', key the run id) or an outside session not yet filed (kind 'outside', key its
-- id) until they may go: behind a slash command, or until the session is quiet where it runs. A row goes once the run
-- records its message, or once it is sent or dropped; what is left at a launch goes out then (outbox.ts).
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  message TEXT NOT NULL,
  error TEXT,
  -- 1 while its send is under way: one found so at a launch may have reached the session already.
  sending INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_by_key ON outbox(kind, key, id);

-- Search over tracked sessions: outside sessions awaiting filing and goal-less runs, by title, first message and folder.
-- Its own index pair, apart from search_index: one shared text index would rank goal hits by statistics that include
-- every session's first message. Same pattern: session_search_index is the keyed content table the triggers keep in
-- step, session_search_fts indexes its text and follows it by rowid, and ensureSessionIndex (sessionIndex.ts) refills
-- it at launch whenever the stored copy of the view's definition differs from the view (so a change to what is indexed
-- reaches every database once). Every trigger here is dropped and recreated, like the view, so a changed body reaches
-- an existing database too.
CREATE TABLE IF NOT EXISTS session_search_index (
  id INTEGER PRIMARY KEY,
  kind TEXT,
  ref_id TEXT,
  text TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_search_ref ON session_search_index(kind, ref_id);

CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
  text, content = 'session_search_index', content_rowid = 'id', tokenize = 'trigram'
);

DROP TRIGGER IF EXISTS session_search_fts_ins;
CREATE TRIGGER session_search_fts_ins AFTER INSERT ON session_search_index BEGIN
  INSERT INTO session_search_fts (rowid, text) VALUES (new.id, new.text);
END;
DROP TRIGGER IF EXISTS session_search_fts_del;
CREATE TRIGGER session_search_fts_del AFTER DELETE ON session_search_index BEGIN
  INSERT INTO session_search_fts (session_search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

-- What the session index holds, defined once. A tracked session is one row, so every word of a query can match
-- anywhere in it: an outside session awaiting filing ('outside', by its id) or a goal-less run ('loose', by its run id).
-- Its text is three lines:
-- - its name: its own (session_titles) first, as on its card;
-- - its first message, 16,000 characters of it at most (INDEXED_MESSAGE_CHARS in sessionIndex.ts, which a test holds
--   every substr below to): far past what anyone types, while a pasted multi-megabyte log does not fill the index. A
--   run's is its step's instruction and, for a session started outside Orbit, that session's own first message. Claude
--   records a slash command as wrapper tags; a card shows "/name args" (outsideLine), so the tags are taken out and
--   the name has its one slash whether or not the record kept it, or "command" would match every such session;
-- - its folder as its card shows it: from ~ when under the home folder settings holds as search.home.
DROP VIEW IF EXISTS session_search_rows;
CREATE VIEW session_search_rows (kind, ref_id, text) AS
  SELECT kind, ref_id,
    name || char(10)
    || replace(replace(replace(replace(replace(replace(replace(message,
         '<command-name>/', ' /'), '<command-name>', ' /'), '</command-name>', ' '),
         '<command-message>', ' '), '</command-message>', ' '), '<command-args>', ' '), '</command-args>', ' ')
    || char(10)
    || CASE WHEN folder = home THEN '~'
         WHEN substr(folder, 1, length(home) + 1) = home || '/' THEN '~' || substr(folder, length(home) + 1)
         ELSE coalesce(folder, '') END
  FROM (
    SELECT 'outside' AS kind, es.id AS ref_id, coalesce(st.title, es.title, '') AS name,
        substr(es.first_message, 1, 16000) AS message, es.folder AS folder, h.value AS home
      FROM external_sessions es
      LEFT JOIN session_titles st ON st.provider = es.provider AND st.native_ref = es.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
      WHERE es.state = 'new'
    UNION ALL
    SELECT 'loose', r.id, coalesce(st.title, r.generated_title, r.title, ''),
        substr(coalesce(s.instruction, ''), 1, 16000) || char(10)
        || coalesce((SELECT substr(es.first_message, 1, 16000) FROM external_sessions es
             WHERE es.run_id = r.id AND r.origin = 'external' ORDER BY es.created_at, es.id LIMIT 1), ''),
        r.folder, h.value
      FROM runs r
      LEFT JOIN steps s ON s.id = r.step_id
      LEFT JOIN session_titles st ON st.provider = r.provider AND st.native_ref = r.native_ref
      LEFT JOIN settings h ON h.key = 'search.home'
      WHERE r.goal_id IS NULL
  );

-- One trigger for each write Orbit makes to something indexed. An update only replaces a row when a field it reads
-- changed: the outside watcher rewrites a listed session's title, first message and folder on every scan, mostly
-- unchanged. Filing or dismissing (state) takes the session's own row out; filing without a goal (run_id) gives the
-- goal-less run it became its first message.
DROP TRIGGER IF EXISTS session_search_outside_ins;
CREATE TRIGGER session_search_outside_ins AFTER INSERT ON external_sessions BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
END;
DROP TRIGGER IF EXISTS session_search_outside_upd;
CREATE TRIGGER session_search_outside_upd AFTER UPDATE OF title, first_message, folder, state, run_id ON external_sessions
WHEN old.title IS NOT new.title OR old.first_message IS NOT new.first_message OR old.folder IS NOT new.folder
  OR old.state IS NOT new.state OR old.run_id IS NOT new.run_id BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'outside' AND ref_id = new.id;
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id = new.run_id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.run_id;
END;
-- The watcher drops a session's row once a run of Orbit's has its provider session.
DROP TRIGGER IF EXISTS session_search_outside_del;
CREATE TRIGGER session_search_outside_del AFTER DELETE ON external_sessions BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = old.id;
END;

-- Goal-less runs: a generated title and a name (through its native ref) change its first line, and filing it into a
-- goal (goal_id) takes its row out. Nothing else of a run that is indexed changes after it is made.
DROP TRIGGER IF EXISTS session_search_loose_ins;
CREATE TRIGGER session_search_loose_ins AFTER INSERT ON runs BEGIN
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.id;
END;
DROP TRIGGER IF EXISTS session_search_loose_upd;
CREATE TRIGGER session_search_loose_upd AFTER UPDATE OF generated_title, goal_id, native_ref ON runs
WHEN old.generated_title IS NOT new.generated_title OR old.goal_id IS NOT new.goal_id OR old.native_ref IS NOT new.native_ref BEGIN
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id = old.id;
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows WHERE kind = 'loose' AND ref_id = new.id;
END;

-- A session's own name is its card's title: naming or renaming one replaces the rows of its provider session (at most
-- one outside session, by the table's unique key; any goal-less runs under that native ref).
DROP TRIGGER IF EXISTS session_search_title_ins;
CREATE TRIGGER session_search_title_ins AFTER INSERT ON session_titles BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;
DROP TRIGGER IF EXISTS session_search_title_upd;
CREATE TRIGGER session_search_title_upd AFTER UPDATE OF title ON session_titles WHEN old.title IS NOT new.title BEGIN
  DELETE FROM session_search_index WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'outside' AND ref_id = (SELECT id FROM external_sessions WHERE provider = new.provider AND native_ref = new.native_ref);
  DELETE FROM session_search_index WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
  INSERT INTO session_search_index (kind, ref_id, text) SELECT * FROM session_search_rows
    WHERE kind = 'loose' AND ref_id IN (SELECT id FROM runs WHERE provider = new.provider AND native_ref = new.native_ref);
END;
